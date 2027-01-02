import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MailPolicyError } from './index.js';
import { assertGrantedMailboxScopes, validateGrantedMailboxScopes } from './oauth.js';
import { normalizeInboundText, stripHtmlToPlainText } from './reply-content.js';

export { normalizeInboundText, stripHtmlToPlainText };

export type RepMailboxProvider = 'gmail' | 'm365' | 'imap_smtp' | 'bcc';
export type MailboxPrivacyTier = 'metadata_only' | 'subject_and_metadata' | 'full_content';
export type MailboxDeliveryStatus = 'provider_accepted' | 'simulated' | 'failed' | 'unknown';
export type MailContentStatus =
  | 'complete'
  | 'snippet_only'
  | 'external_part_pending'
  | 'privacy_redacted'
  | 'unsupported'
  | 'retrieval_failed';

export const MAX_GMAIL_BODY_ATTACHMENT_BYTES = 512 * 1024;
export const DEFAULT_GMAIL_ATTACHMENT_TIMEOUT_MS = 15_000;

export function isFullBodyPrivacyTier(tier: string | null | undefined): boolean {
  return tier === 'full_content' || tier === 'full_body';
}

export interface SyncedEmailMessage {
  externalMessageId: string;
  threadId?: string | null;
  rfcMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  listUnsubscribe?: string | null;
  direction: 'inbound' | 'outbound';
  fromEmail: string;
  toEmails: string[];
  subject: string;
  bodyText?: string | null;
  bodyAvailable?: boolean;
  bodyOmittedByPrivacyTier?: boolean;
  contentStatus?: MailContentStatus;
  occurredAt: string;
}

export interface RedactedEmailMessage {
  externalMessageId: string;
  threadId: string | null;
  rfcMessageId: string | null;
  inReplyTo: string | null;
  subjectMetadata: string | null;
  listUnsubscribe?: string | null;
  direction: 'inbound' | 'outbound';
  fromEmail: string;
  toEmails: string[];
  summary: string;
  bodyText: string | null;
  bodyAvailable?: boolean;
  bodyOmittedByPrivacyTier?: boolean;
  contentStatus?: MailContentStatus;
  hasSubjectOrBody?: boolean;
  visibilityLevel: MailboxPrivacyTier;
  occurredAt: string;
}

export interface RepOutboundEmailInput {
  fromEmail: string;
  toEmail: string;
  subject: string;
  text: string;
  html?: string;
  headers?: Record<string, string>;
  threadId?: string;
  inReplyTo?: string;
  references?: string[];
  idempotencyKey: string;
}

export interface RepOutboundResult {
  provider: RepMailboxProvider;
  externalMessageId: string;
  threadId: string | null;
  rfcMessageId?: string | null;
}

export interface MailboxSyncResult {
  messages: SyncedEmailMessage[];
  nextCursor: Record<string, unknown>;
  removedCount?: number;
  optOutBodyDetectionAvailable?: boolean;
  deltaReset?: boolean;
  reconciling?: boolean;
  resetFolders?: Array<'inbox' | 'sentitems'>;
}

export interface RepMailboxAdapter {
  readonly provider: RepMailboxProvider;
  sync(
    cursor: Record<string, unknown>,
    opts?: { accessToken?: string; maxMessages?: number; privacyTier?: MailboxPrivacyTier },
  ): Promise<MailboxSyncResult>;
  send(
    input: RepOutboundEmailInput,
    opts?: { accessToken?: string; grantedScopes?: readonly string[] | string },
  ): Promise<RepOutboundResult>;
}

const RAW_SECRET_REDACT = /\b(sk_live_[A-Za-z0-9]{16,}|re_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g;
const RFC5322_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const RESERVED_OUTBOUND_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'date',
  'message-id',
  'in-reply-to',
  'references',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
]);

export function assertSafeHeaderValue(value: string, field: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new MailPolicyError('CRLF_INJECTION', `${field} must not contain CR, LF or NUL characters`);
  }
  return value;
}

export function sanitizeOutboundHeaders(headers?: Record<string, string>): Array<[string, string]> {
  if (!headers) return [];
  const entries: Array<[string, string]> = [];
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim();
    if (!RFC5322_HEADER_NAME_RE.test(name)) {
      throw new MailPolicyError('INVALID_HEADER_NAME', `Invalid email header name '${rawName.slice(0, 64)}'`);
    }
    if (RESERVED_OUTBOUND_HEADERS.has(name.toLowerCase())) {
      throw new MailPolicyError('RESERVED_HEADER_NAME', `Custom header '${name}' cannot override transport headers`);
    }
    const value = assertSafeHeaderValue(String(rawValue), `Header ${name}`).trim();
    if (!value) continue;
    entries.push([name, value]);
  }
  return entries;
}

function wrapBase64Lines(text: string): string {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

function encodeRfc2047Subject(subject: string): string {
  if (/^[\x20-\x7e]*$/.test(subject) && subject.length <= 900) return subject;
  const words: string[] = [];
  let chunk = '';
  for (const ch of subject) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

function generateOutboundRfcMessageId(fromEmail: string, idempotencyKey: string, prefix: string): string {
  const domain = normalizeAddr(fromEmail).split('@')[1] || 'archway-crm.local';
  const digest = createHash('sha256').update(`${prefix}:${idempotencyKey}`).digest('hex').slice(0, 32);
  return `<acrm.${prefix}.${digest}@${domain}>`;
}

function buildRepOutboundMimeMessage(
  input: RepOutboundEmailInput,
  extraHeaders: Array<[string, string]>,
  boundaryPrefix: string,
  explicitMessageId?: string,
): { mime: string; messageId: string } {
  const fromEmail = assertSafeHeaderValue(input.fromEmail, 'From').trim();
  const toEmail = assertSafeHeaderValue(input.toEmail, 'To').trim();
  const subject = encodeRfc2047Subject(assertSafeHeaderValue(input.subject, 'Subject'));
  const messageId = explicitMessageId
    ? assertSafeHeaderValue(explicitMessageId, 'Message-ID').trim()
    : generateOutboundRfcMessageId(fromEmail, input.idempotencyKey, boundaryPrefix);
  const inReplyTo = input.inReplyTo ? assertSafeHeaderValue(input.inReplyTo, 'In-Reply-To').trim() : undefined;
  const rawReferences = (input.references ?? [])
    .map((ref) => assertSafeHeaderValue(ref, 'References').trim())
    .filter(Boolean);
  if (inReplyTo && !rawReferences.includes(inReplyTo)) {
    rawReferences.push(inReplyTo);
  }

  const headerLines = [
    `From: ${fromEmail}`,
    `To: ${toEmail}`,
    `Subject: ${subject}`,
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...(rawReferences.length > 0 ? [`References: ${rawReferences.join(' ')}`] : []),
    'MIME-Version: 1.0',
    ...extraHeaders.map(([name, value]) => `${name}: ${value}`),
  ];

  if (input.html) {
    const boundary = `=_acrm_${boundaryPrefix}_${createHash('sha256')
      .update(`${input.idempotencyKey}:${randomBytes(8).toString('hex')}`)
      .digest('hex')
      .slice(0, 24)}`;
    return {
      messageId,
      mime: [
        ...headerLines,
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset="UTF-8"',
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase64Lines(input.text),
        `--${boundary}`,
        'Content-Type: text/html; charset="UTF-8"',
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase64Lines(input.html),
        `--${boundary}--`,
        '',
      ].join('\r\n'),
    };
  }

  return {
    messageId,
    mime: [
      ...headerLines,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      input.text.replace(/\r?\n/g, '\r\n'),
    ].join('\r\n'),
  };
}

export function resolveM365MessageBody(opts: {
  body?: { contentType?: string; content?: string } | null;
  bodyPreview?: string | null;
  fullContent: boolean;
}): {
  bodyText: string | null;
  bodyAvailable: boolean;
  bodyOmittedByPrivacyTier: boolean;
  contentStatus: MailContentStatus;
} {
  const previewNormalized =
    typeof opts.bodyPreview === 'string' && opts.bodyPreview.trim().length > 0
      ? normalizeInboundText(opts.bodyPreview)
      : null;

  if (!opts.fullContent) {
    return {
      bodyText: previewNormalized,
      bodyAvailable: false,
      bodyOmittedByPrivacyTier: true,
      contentStatus: 'privacy_redacted',
    };
  }

  const rawContent = typeof opts.body?.content === 'string' ? opts.body.content : '';
  if (rawContent.trim().length > 0) {
    const isHtml = opts.body?.contentType?.toLowerCase() === 'html';
    const extracted = isHtml ? stripHtmlToPlainText(rawContent) : normalizeInboundText(rawContent).trim();
    if (extracted.length > 0) {
      return {
        bodyText: extracted,
        bodyAvailable: true,
        bodyOmittedByPrivacyTier: false,
        contentStatus: 'complete',
      };
    }
  }

  // Never promote truncated 255-char bodyPreview to bodyAvailable: true when full body.content is absent/empty.
  return {
    bodyText: previewNormalized,
    bodyAvailable: false,
    bodyOmittedByPrivacyTier: false,
    contentStatus: 'snippet_only',
  };
}

export interface GmailMimePart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailMimePart[];
}

export type GmailAttachmentFetchOutcome =
  | { kind: 'ok'; data: string }
  | { kind: 'failed'; error: string }
  | { kind: 'rate_limited'; retryAfterHeader: string | null }
  | { kind: 'budget_exceeded' };

export type GmailAttachmentFetcher = (
  attachmentId: string,
  declaredSize?: number,
) => Promise<GmailAttachmentFetchOutcome>;

export type ResolvedGmailBodyOutcome =
  | {
      kind: 'resolved';
      bodyText: string | null;
      bodyAvailable: boolean;
      bodyOmittedByPrivacyTier: boolean;
      contentStatus: MailContentStatus;
    }
  | { kind: 'rate_limited'; retryAfterHeader: string | null }
  | { kind: 'budget_exceeded' };

export function decodeGmailBase64Url(data: string): string {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function isGmailAttachmentDisposition(part: GmailMimePart): boolean {
  if (typeof part.filename === 'string' && part.filename.trim().length > 0) {
    return true;
  }
  if (Array.isArray(part.headers)) {
    const cd = part.headers.find((h) => h.name?.toLowerCase() === 'content-disposition')?.value ?? '';
    if (/^\s*attachment\b/i.test(cd)) {
      return true;
    }
  }
  return false;
}

interface GmailBodyCandidates {
  inlinePlain: string | null;
  inlineHtml: string | null;
  plainAttachment: { attachmentId: string; size?: number } | null;
  htmlAttachment: { attachmentId: string; size?: number } | null;
  hasSupportedTextPart: boolean;
}

function collectGmailBodyCandidates(payload?: GmailMimePart): GmailBodyCandidates {
  const out: GmailBodyCandidates = {
    inlinePlain: null,
    inlineHtml: null,
    plainAttachment: null,
    htmlAttachment: null,
    hasSupportedTextPart: false,
  };
  if (!payload) return out;
  const walk = (part: GmailMimePart) => {
    const mime = (part.mimeType ?? '').toLowerCase();
    const isTextPart = mime === 'text/plain' || mime === 'text/html';
    if (isTextPart && !isGmailAttachmentDisposition(part)) {
      out.hasSupportedTextPart = true;
      if (typeof part.body?.data === 'string' && part.body.data.length > 0) {
        if (mime === 'text/plain' && out.inlinePlain === null) {
          const decoded = decodeGmailBase64Url(part.body.data).trim();
          if (decoded) out.inlinePlain = decoded;
        } else if (mime === 'text/html' && out.inlineHtml === null) {
          const decoded = decodeGmailBase64Url(part.body.data);
          if (decoded.trim()) out.inlineHtml = decoded;
        }
      } else if (typeof part.body?.attachmentId === 'string' && part.body.attachmentId.trim().length > 0) {
        const attachmentId = part.body.attachmentId.trim();
        const size = typeof part.body.size === 'number' && Number.isFinite(part.body.size) ? part.body.size : undefined;
        if (mime === 'text/plain' && out.plainAttachment === null) {
          out.plainAttachment = { attachmentId, size };
        } else if (mime === 'text/html' && out.htmlAttachment === null) {
          out.htmlAttachment = { attachmentId, size };
        }
      }
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) {
        walk(child);
      }
    }
  };
  walk(payload);
  return out;
}

export async function resolveGmailMessageBody(opts: {
  payload?: GmailMimePart;
  snippet?: string | null;
  fetchFull: boolean;
  fetchAttachment?: GmailAttachmentFetcher;
  maxAttachmentBytes?: number;
}): Promise<ResolvedGmailBodyOutcome> {
  const snippetNormalized =
    typeof opts.snippet === 'string' && opts.snippet.trim().length > 0
      ? normalizeInboundText(opts.snippet)
      : null;

  if (!opts.fetchFull) {
    return {
      kind: 'resolved',
      bodyText: snippetNormalized,
      bodyAvailable: false,
      bodyOmittedByPrivacyTier: true,
      contentStatus: 'privacy_redacted',
    };
  }

  const maxBytes = Math.max(
    1024,
    Math.trunc(opts.maxAttachmentBytes ?? MAX_GMAIL_BODY_ATTACHMENT_BYTES),
  );
  const candidates = collectGmailBodyCandidates(opts.payload);

  if (candidates.inlinePlain) {
    return {
      kind: 'resolved',
      bodyText: normalizeInboundText(candidates.inlinePlain),
      bodyAvailable: true,
      bodyOmittedByPrivacyTier: false,
      contentStatus: 'complete',
    };
  }

  let attachmentFetchFailed = false;
  let externalPartSkipped = false;

  const tryFetchBodyAttachment = async (
    att: { attachmentId: string; size?: number },
    isHtml: boolean,
  ): Promise<
    | { kind: 'text'; text: string }
    | { kind: 'none' }
    | { kind: 'rate_limited'; retryAfterHeader: string | null }
    | { kind: 'budget_exceeded' }
  > => {
    if (!opts.fetchAttachment) {
      externalPartSkipped = true;
      return { kind: 'none' };
    }
    if (typeof att.size === 'number' && att.size > maxBytes) {
      attachmentFetchFailed = true;
      return { kind: 'none' };
    }
    const fetched = await opts.fetchAttachment(att.attachmentId, att.size);
    if (fetched.kind === 'rate_limited') return fetched;
    if (fetched.kind === 'budget_exceeded') return fetched;
    if (fetched.kind === 'failed') {
      attachmentFetchFailed = true;
      return { kind: 'none' };
    }
    const decodedBytes = Buffer.from(fetched.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (decodedBytes.byteLength > maxBytes) {
      attachmentFetchFailed = true;
      return { kind: 'none' };
    }
    const rawText = decodedBytes.toString('utf8');
    const extracted = isHtml ? stripHtmlToPlainText(rawText) : rawText.trim();
    if (!extracted) {
      return { kind: 'none' };
    }
    return { kind: 'text', text: normalizeInboundText(extracted) };
  };

  if (candidates.plainAttachment) {
    const plainRes = await tryFetchBodyAttachment(candidates.plainAttachment, false);
    if (plainRes.kind === 'rate_limited' || plainRes.kind === 'budget_exceeded') return plainRes;
    if (plainRes.kind === 'text') {
      return {
        kind: 'resolved',
        bodyText: plainRes.text,
        bodyAvailable: true,
        bodyOmittedByPrivacyTier: false,
        contentStatus: 'complete',
      };
    }
  }

  if (candidates.inlineHtml) {
    const stripped = stripHtmlToPlainText(candidates.inlineHtml);
    if (stripped) {
      return {
        kind: 'resolved',
        bodyText: normalizeInboundText(stripped),
        bodyAvailable: true,
        bodyOmittedByPrivacyTier: false,
        contentStatus: 'complete',
      };
    }
  }

  if (candidates.htmlAttachment) {
    const htmlRes = await tryFetchBodyAttachment(candidates.htmlAttachment, true);
    if (htmlRes.kind === 'rate_limited' || htmlRes.kind === 'budget_exceeded') return htmlRes;
    if (htmlRes.kind === 'text') {
      return {
        kind: 'resolved',
        bodyText: htmlRes.text,
        bodyAvailable: true,
        bodyOmittedByPrivacyTier: false,
        contentStatus: 'complete',
      };
    }
  }

  // Never promote message.snippet to bodyAvailable: true when no decoded MIME body was retrieved.
  let contentStatus: MailContentStatus;
  if (attachmentFetchFailed) {
    contentStatus = 'retrieval_failed';
  } else if (externalPartSkipped) {
    contentStatus = 'external_part_pending';
  } else if (snippetNormalized) {
    contentStatus = 'snippet_only';
  } else if (opts.payload && !candidates.hasSupportedTextPart) {
    contentStatus = 'unsupported';
  } else {
    contentStatus = 'snippet_only';
  }

  return {
    kind: 'resolved',
    bodyText: snippetNormalized,
    bodyAvailable: false,
    bodyOmittedByPrivacyTier: false,
    contentStatus,
  };
}

function normalizeAddr(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1]! : raw).trim().toLowerCase();
}

export function mailboxReplyContent(
  msg: Pick<SyncedEmailMessage, 'subject' | 'bodyText'>,
  tier: MailboxPrivacyTier,
) {
  return {
    subject: tier === 'subject_and_metadata' || tier === 'full_content'
      ? msg.subject.replace(RAW_SECRET_REDACT, '[REDACTED]').slice(0, 240)
      : '',
    bodyText: tier === 'full_content' && msg.bodyText
      ? msg.bodyText.replace(RAW_SECRET_REDACT, '[REDACTED]').slice(0, 12000)
      : '',
  };
}

function normalizeRfcHeaderToken(raw: string | null | undefined, maxLen = 512): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

function parseRfcReferencesHeader(raw: string | null | undefined): string[] | undefined {
  const normalized = normalizeRfcHeaderToken(raw, 2048);
  if (!normalized) return undefined;
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const part of normalized.split(/\s+/)) {
    const token = part.trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    refs.push(token);
  }
  return refs.length > 0 ? refs : undefined;
}

/**
 * Enforces mailbox privacy tier before anything is persisted to crm_activities.
 * Default is `metadata_only`: preserves participant relationship graph without storing content.
 */
export function applyPrivacyTier(
  msg: SyncedEmailMessage,
  tier: MailboxPrivacyTier = 'metadata_only',
): RedactedEmailMessage {
  const fromEmail = normalizeAddr(msg.fromEmail);
  const toEmails = msg.toEmails.map(normalizeAddr).filter(Boolean);
  const directionLabel = msg.direction === 'inbound' ? `Email from ${fromEmail}` : `Email to ${toEmails[0] ?? 'recipient'}`;
  const threadId = normalizeRfcHeaderToken(msg.threadId, 320);
  const rfcMessageId = normalizeRfcHeaderToken(msg.rfcMessageId, 512);
  const inReplyTo = normalizeRfcHeaderToken(msg.inReplyTo, 512);
  const listUnsubscribe = normalizeRfcHeaderToken(msg.listUnsubscribe, 1024);
  const normalizedSubject = normalizeInboundText(msg.subject);
  const normalizedBody = typeof msg.bodyText === 'string' ? normalizeInboundText(msg.bodyText) : null;
  const isFullTier = isFullBodyPrivacyTier(tier);
  const hasSubjectOrBody = Boolean(
    normalizedSubject.trim().length > 0 || (normalizedBody && normalizedBody.trim().length > 0),
  );
  // Honor explicit adapter signals first: Gmail format=metadata, M365 subject_and_metadata,
  // and IMAP snippet/metadata modes explicitly set bodyAvailable=false and bodyOmittedByPrivacyTier=true
  // because they only fetched a truncated preview or headers. When an explicit adapter flag is absent
  // (e.g. BCC/direct sync payload), full body was available for in-memory opt-out scanning iff bodyText was provided.
  const hasReadableBody =
    msg.bodyAvailable !== undefined
      ? msg.bodyAvailable
      : Boolean(normalizedBody && normalizedBody.trim().length > 0);
  const bodyOmittedByPrivacyTier =
    msg.bodyOmittedByPrivacyTier !== undefined
      ? msg.bodyOmittedByPrivacyTier
      : isFullTier
        ? false
        : !hasReadableBody;
  const contentStatus: MailContentStatus =
    msg.contentStatus ??
    (hasReadableBody
      ? 'complete'
      : bodyOmittedByPrivacyTier || !isFullTier
        ? 'privacy_redacted'
        : 'snippet_only');

  if (tier === 'metadata_only') {
    return {
      externalMessageId: msg.externalMessageId,
      threadId,
      rfcMessageId,
      inReplyTo,
      subjectMetadata: null,
      ...(listUnsubscribe ? { listUnsubscribe } : {}),
      direction: msg.direction,
      fromEmail,
      toEmails,
      summary: `${directionLabel} [subject redacted · metadata_only]`,
      bodyText: null,
      bodyAvailable: hasReadableBody,
      bodyOmittedByPrivacyTier,
      contentStatus,
      hasSubjectOrBody,
      visibilityLevel: 'metadata_only',
      occurredAt: msg.occurredAt,
    };
  }

  const content = mailboxReplyContent({ subject: normalizedSubject, bodyText: normalizedBody }, tier);
  const cleanSubject = content.subject || '(no subject)';
  const subjectMetadata =
    normalizedSubject.replace(RAW_SECRET_REDACT, '[REDACTED]').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 500) || null;
  if (tier === 'subject_and_metadata') {
    return {
      externalMessageId: msg.externalMessageId,
      threadId,
      rfcMessageId,
      inReplyTo,
      subjectMetadata,
      ...(listUnsubscribe ? { listUnsubscribe } : {}),
      direction: msg.direction,
      fromEmail,
      toEmails,
      summary: `${directionLabel}: ${cleanSubject}`,
      bodyText: null,
      bodyAvailable: hasReadableBody,
      bodyOmittedByPrivacyTier,
      contentStatus,
      hasSubjectOrBody,
      visibilityLevel: 'subject_and_metadata',
      occurredAt: msg.occurredAt,
    };
  }

  return {
    externalMessageId: msg.externalMessageId,
    threadId,
    rfcMessageId,
    inReplyTo,
    subjectMetadata,
    ...(listUnsubscribe ? { listUnsubscribe } : {}),
    direction: msg.direction,
    fromEmail,
    toEmails,
    summary: `${directionLabel}: ${cleanSubject}`,
    bodyText: content.bodyText || null,
    bodyAvailable: hasReadableBody,
    bodyOmittedByPrivacyTier: false,
    contentStatus,
    hasSubjectOrBody,
    visibilityLevel: 'full_content',
    occurredAt: msg.occurredAt,
  };
}

/**
 * Enforces per-mailbox daily send cap and recipient consent before Lane 1 1:1 outreach.
 */
export function enforceRepSendPolicy(opts: {
  dailySentCount: number;
  dailySendCap: number;
  recipientConsentState?: string | null;
  mailboxStatus: string;
}): void {
  if (opts.mailboxStatus !== 'active') {
    throw new MailPolicyError('MAILBOX_NOT_ACTIVE', `Mailbox is '${opts.mailboxStatus}' and cannot send email`);
  }
  if (opts.recipientConsentState === 'withdrawn') {
    throw new MailPolicyError(
      'CONSENT_WITHDRAWN',
      'Recipient has withdrawn email consent; refusing Lane 1 outbound send fail-closed',
    );
  }
  if (opts.dailySentCount >= opts.dailySendCap) {
    throw new MailPolicyError(
      'DAILY_SEND_CAP_REACHED',
      `Mailbox daily send cap reached (${opts.dailySentCount}/${opts.dailySendCap})`,
    );
  }
}

export type MailboxSyncHealth = 'healthy' | 'degraded';

/** Default maximum acceptable age (ms) since last healthy mailbox sync (15 minutes). */
export const DEFAULT_MAILBOX_MAX_SYNC_AGE_MS = 15 * 60_000;

export type MailboxSyncHealthCode =
  | 'healthy'
  | 'gmail_reconcile_incomplete'
  | 'm365_reconcile_incomplete'
  | 'm365_continuation_pending'
  | 'sync_cursor_stale'
  | 'sync_pages_pending'
  | 'sync_messages_pending'
  | 'reconsent_required'
  | 'mailbox_sync_unhealthy';

export interface AssessMailboxSyncHealthOptions {
  /** Maximum acceptable age (ms) since lastHealthySyncAt (or lastSyncedAt) before sync is considered stale. */
  maxStaleMs?: number;
  /** When true and maxStaleMs is active, require a valid lastHealthySyncAt/lastSyncedAt timestamp. */
  requireFreshSync?: boolean;
  /** Injectable clock for deterministic staleness checks (defaults to Date.now()). */
  now?: Date | number;
  /** Optional provider + granted OAuth scopes to surface re-consent requirements in mailbox health. */
  provider?: RepMailboxProvider;
  grantedScopes?: readonly string[] | string | null;
}

export interface MailboxSyncHealthAssessment {
  healthy: boolean;
  code?: MailboxSyncHealthCode;
  reason?: 'mailbox_sync_unhealthy' | 'reconsent_required';
  detail?: string;
  syncHealth: MailboxSyncHealth;
  pendingCount: number;
  reconciliationRequired: boolean;
  reconciliationPagesProcessed: number;
  hasPendingPages: boolean;
  stale: boolean;
  lastSyncError: string | null;
  reconsentRequired?: boolean;
  missingScopes?: string[];
}

export function resolveMailboxMaxSyncAgeMs(opts: {
  explicitMs?: number;
  depsMs?: number;
  env?: Record<string, string | undefined>;
} = {}): number | undefined {
  const env = opts.env ?? process.env;
  const isProduction = env.NODE_ENV === 'production';

  const parseCandidate = (val: unknown): number | null | 'disabled' => {
    if (val === undefined || val === null) return null;
    const raw = typeof val === 'number' ? val : String(val).trim();
    if (raw === '') return null;
    const parsed = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    const num = Math.trunc(parsed);
    if (num <= 0) return isProduction ? null : 'disabled';
    return num;
  };

  for (const candidate of [opts.explicitMs, opts.depsMs, env.CRM_MAILBOX_MAX_SYNC_AGE_MS]) {
    const parsed = parseCandidate(candidate);
    if (parsed === 'disabled') return undefined;
    if (parsed !== null) return parsed;
  }
  return DEFAULT_MAILBOX_MAX_SYNC_AGE_MS;
}

export interface GmailSyncCursor {
  historyId?: string;
  lastSyncedAt?: string;
  lastSyncAttemptAt?: string;
  lastHealthySyncAt?: string;
  syncHealth?: MailboxSyncHealth;
  lastSyncError?: string;
  historyPageToken?: string;
  pendingMessageIds?: string[];
  pendingTargetHistoryId?: string;
  reconciliationRequired?: boolean;
  reconciliationPageToken?: string;
  reconciliationQuery?: string;
  reconciliationPagesFetched?: number;
  gmailReconcilePending?: boolean;
  gmailReconcileNextPageToken?: string;
  gmailReconcileTargetHistoryId?: string;
  gmailReconcilePagesProcessed?: number;
  pendingPages?: boolean;
  hasPendingPages?: boolean;
  liveCatchUpPending?: boolean;
  maxHealthyAgeMs?: number;
  reconsentRequired?: boolean;
  missingScopes?: string[];
}

export interface Microsoft365SyncCursor {
  /** Completed Inbox @odata.deltaLink checkpoint (never stores an unfinished @odata.nextLink). */
  deltaLink?: string;
  /** Completed Inbox @odata.deltaLink checkpoint alias. */
  inboxDeltaLink?: string;
  /** Completed Sent Items @odata.deltaLink checkpoint (never stores an unfinished @odata.nextLink). */
  sentDeltaLink?: string;
  /** Active unfinished @odata.nextLink continuation page (Inbox or Sent). */
  m365NextLink?: string;
  /** Unfinished Inbox @odata.nextLink continuation page. */
  inboxNextLink?: string;
  /** Unfinished Sent Items @odata.nextLink continuation page. */
  sentNextLink?: string;
  hasPendingPages?: boolean;
  missingDeltaCheckpoint?: boolean;
  deltaReset?: boolean;
  reconciling?: boolean;
  m365ReconcilePending?: boolean;
  m365DeltaResetFolders?: Array<'inbox' | 'sentitems'>;
  lastDeltaResetAt?: string;
  m365DeltaResetCount?: number;
  lastSyncedAt?: string;
  lastSyncAttemptAt?: string;
  lastHealthySyncAt?: string;
  syncHealth?: MailboxSyncHealth;
  lastSyncError?: string;
  maxHealthyAgeMs?: number;
  reconsentRequired?: boolean;
  missingScopes?: string[];
}

export interface GmailWorkspaceAdapterOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Maximum retry attempts for transient HTTP (429/5xx) and network errors (default: 3). */
  maxRetries?: number;
  /** Base exponential backoff delay in milliseconds (default: 150; set 0 in tests). */
  retryBaseDelayMs?: number;
  /** Injectable sleep hook for deterministic retry backoff tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable clock for deterministic cursor timestamps in tests. */
  now?: () => Date;
  /** Maximum history/message list pages to consume in one sync call (default: 20). */
  maxPagesPerSync?: number;
  /** Maximum reconciliation pages to process per sync tick during 404 expired-history recovery (default: 10). */
  maxReconciliationPages?: number;
  /** Overlap buffer in seconds subtracted from lastHealthySyncAt/lastSyncedAt during 404 reconciliation (default: 86400). */
  reconcileOverlapSec?: number;
  /** Default lookback window in seconds when no prior sync timestamp exists for 404 reconciliation (default: 604800). */
  reconcileDefaultLookbackSec?: number;
  /** Hard maximum lookback window in seconds for 404 reconciliation (default: 2592000). */
  reconcileMaxLookbackSec?: number;
  /** Per-request timeout (ms) when retrieving external MIME body attachments (default: 15000). */
  attachmentTimeoutMs?: number;
  /** Maximum decoded size in bytes for Gmail body attachments (default: 524288). */
  maxAttachmentBytes?: number;
}

const TRANSIENT_GMAIL_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_GMAIL_MAX_RETRIES = 3;
const DEFAULT_GMAIL_RETRY_BASE_DELAY_MS = 150;
const DEFAULT_GMAIL_MAX_RETRY_DELAY_MS = 5000;
const DEFAULT_GMAIL_MAX_PAGES_PER_SYNC = 20;
const DEFAULT_GMAIL_MAX_RECONCILIATION_PAGES = 10;
const DEFAULT_GMAIL_RECONCILE_OVERLAP_SEC = 24 * 60 * 60;
const DEFAULT_GMAIL_RECONCILE_DEFAULT_LOOKBACK_SEC = 7 * 24 * 60 * 60;
const DEFAULT_GMAIL_RECONCILE_MAX_LOOKBACK_SEC = 30 * 24 * 60 * 60;

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readNonNegativeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return 0;
}

function buildGmailReconciliationQuery(
  cursor: Record<string, unknown>,
  now: Date,
  opts: { overlapSec: number; defaultLookbackSec: number; maxLookbackSec: number },
): string {
  const nowSec = Math.max(0, Math.floor(now.getTime() / 1000));
  const anchorIso = readNonEmptyString(cursor.lastHealthySyncAt) ?? readNonEmptyString(cursor.lastSyncedAt);
  const anchorMs = anchorIso ? Date.parse(anchorIso) : Number.NaN;
  const minAllowedSec = Math.max(0, nowSec - opts.maxLookbackSec);

  let sinceSec: number;
  if (Number.isFinite(anchorMs)) {
    const anchorSec = Math.min(Math.floor(anchorMs / 1000), nowSec);
    sinceSec = Math.max(minAllowedSec, anchorSec - opts.overlapSec);
  } else {
    sinceSec = Math.max(0, nowSec - opts.defaultLookbackSec);
  }
  return `after:${Math.max(0, sinceSec)}`;
}

function readHistoryIdValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  return null;
}

function readUniqueStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const clean =
      typeof item === 'number' && Number.isFinite(item)
        ? String(Math.trunc(item))
        : readNonEmptyString(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function readPositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

const M365_EXPIRED_DELTA_CODE_RE = /\b(?:syncStateNotFound|resyncRequired|syncStateInvalid|errorSyncStateNotFound)\b/i;

/**
 * Detects Microsoft Graph expired/invalid delta sync cursor errors:
 * HTTP 410 Gone, or Graph error codes `syncStateNotFound` / `resyncRequired` /
 * `syncStateInvalid` / `ErrorSyncStateNotFound`.
 */
export function isM365ExpiredDeltaError(status: number, bodyOrMessage: string): boolean {
  if (status === 410) return true;
  if (!bodyOrMessage) return false;
  if (/\b(?:http\s+410|status\s+410|failed\s*\(410\))/i.test(bodyOrMessage)) return true;
  if (M365_EXPIRED_DELTA_CODE_RE.test(bodyOrMessage)) return true;
  try {
    const parsed = JSON.parse(bodyOrMessage) as {
      error?: { code?: string; message?: string; innerError?: { code?: string } };
    };
    const codes = [
      parsed?.error?.code,
      parsed?.error?.innerError?.code,
      parsed?.error?.message,
    ].filter((v): v is string => typeof v === 'string');
    return codes.some((c) => M365_EXPIRED_DELTA_CODE_RE.test(c));
  } catch {
    return false;
  }
}

export function isM365ContinuationLink(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/(?:[?&]|^)\$?skiptoken=/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    for (const key of parsed.searchParams.keys()) {
      const lower = key.toLowerCase();
      if (lower === '$skiptoken' || lower === 'skiptoken') return true;
    }
  } catch {
    // Non-URL string already checked via regex above.
  }
  return false;
}

function pickHigherHistoryId(current: string | null, candidate: string | null): string | null {
  if (!candidate) return current;
  if (!current) return candidate;
  if (/^\d+$/.test(current) && /^\d+$/.test(candidate)) {
    return BigInt(candidate) >= BigInt(current) ? candidate : current;
  }
  return candidate;
}

export function assessMailboxSyncHealth(
  cursor: unknown,
  opts: AssessMailboxSyncHealthOptions = {},
): MailboxSyncHealthAssessment {
  const obj =
    cursor && typeof cursor === 'object' && !Array.isArray(cursor)
      ? (cursor as Record<string, unknown>)
      : {};
  const syncHealth: MailboxSyncHealth = obj.syncHealth === 'degraded' ? 'degraded' : 'healthy';
  const pendingIds = readUniqueStringArray(obj.pendingMessageIds);
  const imapPendingUids = readUniqueStringArray(obj.imapPendingUids);
  const pendingCount = pendingIds.length + imapPendingUids.length;
  const gmailReconcileNextPageToken = readNonEmptyString(obj.gmailReconcileNextPageToken);
  const gmailReconcilePending =
    obj.gmailReconcilePending === true || Boolean(gmailReconcileNextPageToken);
  const m365ReconcilePending =
    obj.m365ReconcilePending === true || obj.reconciling === true;
  const reconciliationRequired =
    obj.reconciliationRequired === true || gmailReconcilePending || m365ReconcilePending;
  const reconciliationPagesProcessed = Math.max(
    readNonNegativeInt(obj.gmailReconcilePagesProcessed),
    readNonNegativeInt(obj.reconciliationPagesFetched),
  );
  const liveCatchUpPending = obj.liveCatchUpPending === true;

  const gmailPendingPages = Boolean(
    readNonEmptyString(obj.historyPageToken) ||
      readNonEmptyString(obj.reconciliationPageToken) ||
      gmailReconcileNextPageToken,
  );
  const m365NextLink = readNonEmptyString(obj.m365NextLink);
  const inboxNextLink = readNonEmptyString(obj.inboxNextLink);
  const sentNextLink = readNonEmptyString(obj.sentNextLink);
  const legacyDeltaLinks = [
    readNonEmptyString(obj.deltaLink),
    readNonEmptyString(obj.inboxDeltaLink),
    readNonEmptyString(obj.sentDeltaLink),
  ].filter((link): link is string => Boolean(link && isM365ContinuationLink(link)));
  const m365PendingPages = Boolean(
    m365NextLink || inboxNextLink || sentNextLink || legacyDeltaLinks.length > 0,
  );
  const imapHasMore = obj.hasMore === true;
  const explicitPendingPages = obj.hasPendingPages === true || obj.pendingPages === true;
  const hasPendingPages =
    gmailPendingPages || m365PendingPages || imapHasMore || explicitPendingPages;
  const lastSyncError = readNonEmptyString(obj.lastSyncError);
  const missingDeltaCheckpoint =
    obj.missingDeltaCheckpoint === true || lastSyncError === 'm365_missing_delta_checkpoint';

  const maxStaleMs = readPositiveNumber(opts.maxStaleMs) ?? readPositiveNumber(obj.maxHealthyAgeMs);
  const lastHealthyIso =
    readNonEmptyString(obj.lastHealthySyncAt) ?? readNonEmptyString(obj.lastSyncedAt);
  let stale = false;
  let staleDetail: string | null = null;
  if (maxStaleMs !== null) {
    if (lastHealthyIso) {
      const lastHealthyMs = Date.parse(lastHealthyIso);
      const nowMs =
        opts.now instanceof Date
          ? opts.now.getTime()
          : typeof opts.now === 'number' && Number.isFinite(opts.now)
            ? opts.now
            : Date.now();
      if (!Number.isFinite(lastHealthyMs) || nowMs - lastHealthyMs > maxStaleMs) {
        stale = true;
        staleDetail = Number.isFinite(lastHealthyMs)
          ? `last healthy sync is stale (${Math.round((nowMs - lastHealthyMs) / 1000)}s > ${Math.round(maxStaleMs / 1000)}s)`
          : 'last healthy sync timestamp is invalid';
      }
    } else if (opts.requireFreshSync === true) {
      stale = true;
      staleDetail = 'mailbox has no recorded healthy sync timestamp';
    }
  }

  const scopeValidation =
    (opts.provider === 'm365' || opts.provider === 'gmail') && opts.grantedScopes !== undefined
      ? validateGrantedMailboxScopes(opts.provider, opts.grantedScopes, 'send')
      : null;
  const cursorReconsentRequired = obj.reconsentRequired === true;
  const reconsentRequired = cursorReconsentRequired || Boolean(scopeValidation && !scopeValidation.ok);
  const missingScopes =
    scopeValidation && !scopeValidation.ok
      ? scopeValidation.missingScopes
      : readUniqueStringArray(obj.missingScopes);

  const reasons: string[] = [];
  if (reconsentRequired) {
    reasons.push(
      scopeValidation?.message ??
        (missingScopes.length > 0
          ? `MAILBOX_INSUFFICIENT_SCOPE: re-consent required for missing scope(s): ${missingScopes.join(', ')}`
          : 'MAILBOX_INSUFFICIENT_SCOPE: mailbox re-consent required'),
    );
  }
  if (syncHealth === 'degraded') {
    reasons.push(lastSyncError ? `syncHealth is degraded (${lastSyncError})` : 'syncHealth is degraded');
  } else if (missingDeltaCheckpoint) {
    reasons.push('m365_missing_delta_checkpoint');
  }
  if (pendingIds.length > 0) {
    reasons.push(`${pendingIds.length} unresolved pending message(s)`);
  }
  if (imapPendingUids.length > 0) {
    reasons.push(`${imapPendingUids.length} pending IMAP UID(s)`);
  }
  if (m365ReconcilePending) {
    reasons.push('m365_reconcile_incomplete: Microsoft 365 delta reset reconciliation in progress');
  } else if (reconciliationRequired) {
    reasons.push(
      reconciliationPagesProcessed > 0
        ? `gmail_reconcile_incomplete (${reconciliationPagesProcessed} page(s) processed; continuation pending)`
        : 'gmail_reconcile_incomplete: history reconciliation incomplete',
    );
  }
  if (liveCatchUpPending) {
    reasons.push('live history catch-up pending');
  }
  if (m365PendingPages) {
    reasons.push('Microsoft 365 delta continuation page pending');
  } else if (gmailPendingPages || imapHasMore || explicitPendingPages) {
    reasons.push('paginated sync continuation pending');
  }
  if (stale && staleDetail) {
    reasons.push(staleDetail);
  }

  if (reasons.length > 0) {
    let code: MailboxSyncHealthCode = 'mailbox_sync_unhealthy';
    if (reconsentRequired) {
      code = 'reconsent_required';
    } else if (m365ReconcilePending) {
      code = 'm365_reconcile_incomplete';
    } else if (m365PendingPages) {
      code = 'm365_continuation_pending';
    } else if (gmailReconcilePending || reconciliationRequired) {
      code = 'gmail_reconcile_incomplete';
    } else if (stale) {
      code = 'sync_cursor_stale';
    } else if (hasPendingPages) {
      code = 'sync_pages_pending';
    } else if (pendingCount > 0) {
      code = 'sync_messages_pending';
    }
    return {
      healthy: false,
      code,
      reason: reconsentRequired ? 'reconsent_required' : 'mailbox_sync_unhealthy',
      detail: reasons.join('; '),
      syncHealth:
        reconsentRequired || syncHealth === 'degraded' || stale || reconciliationRequired || missingDeltaCheckpoint
          ? 'degraded'
          : syncHealth,
      pendingCount,
      reconciliationRequired,
      reconciliationPagesProcessed,
      hasPendingPages,
      stale,
      lastSyncError,
      ...(reconsentRequired ? { reconsentRequired: true, missingScopes } : {}),
    };
  }

  return {
    healthy: true,
    code: 'healthy',
    syncHealth: 'healthy',
    pendingCount: 0,
    reconciliationRequired: false,
    reconciliationPagesProcessed: 0,
    hasPendingPages: false,
    stale: false,
    lastSyncError: null,
  };
}

function hasGmailLabel(labelIds: readonly string[] | undefined, target: string): boolean {
  if (!Array.isArray(labelIds)) return false;
  const upper = target.toUpperCase();
  return labelIds.some((label) => typeof label === 'string' && label.trim().toUpperCase() === upper);
}

function isGmailDraftLabelSet(labelIds: readonly string[] | undefined): boolean {
  return hasGmailLabel(labelIds, 'DRAFT');
}

interface GmailRawCandidate {
  id?: string;
  threadId?: string;
  rfcMessageId?: string;
  inReplyTo?: string;
  labelIds?: string[];
  direction?: 'inbound' | 'outbound';
  from?: string;
  to?: string[];
  subject?: string;
  snippet?: string;
  bodyText?: string;
  internalDate?: string;
}

interface GmailListResponse {
  historyId?: string | number;
  nextPageToken?: string;
  history?: Array<{
    messagesAdded?: Array<{ message?: GmailRawCandidate }>;
  }>;
  messages?: GmailRawCandidate[];
}

type GmailSyncMode =
  | { kind: 'drain_only' }
  | { kind: 'initial_seed' }
  | { kind: 'history'; startHistoryId: string; pageToken: string | null }
  | { kind: 'messages_reconcile'; pageToken: string | null };

/**
 * Adapter 1: Google Workspace (Gmail REST API v1).
 * Credentials live exclusively in Archway Connect (`connect:` binding ref); short-lived access tokens are injected at runtime.
 */
export class GmailWorkspaceAdapter implements RepMailboxAdapter {
  readonly provider = 'gmail' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly maxPagesPerSync: number;
  private readonly maxReconciliationPages: number;
  private readonly reconcileOverlapSec: number;
  private readonly reconcileDefaultLookbackSec: number;
  private readonly reconcileMaxLookbackSec: number;
  private readonly attachmentTimeoutMs: number;
  private readonly maxAttachmentBytes: number;

  constructor(opts: GmailWorkspaceAdapterOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? 'https://gmail.googleapis.com/gmail/v1').replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.maxRetries = Math.max(0, Math.trunc(opts.maxRetries ?? DEFAULT_GMAIL_MAX_RETRIES));
    this.retryBaseDelayMs = Math.max(0, Math.trunc(opts.retryBaseDelayMs ?? DEFAULT_GMAIL_RETRY_BASE_DELAY_MS));
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = opts.now ?? (() => new Date());
    this.maxPagesPerSync = Math.max(1, Math.trunc(opts.maxPagesPerSync ?? DEFAULT_GMAIL_MAX_PAGES_PER_SYNC));
    this.maxReconciliationPages = Math.max(
      1,
      Math.trunc(opts.maxReconciliationPages ?? DEFAULT_GMAIL_MAX_RECONCILIATION_PAGES),
    );
    this.reconcileOverlapSec = Math.max(
      0,
      Math.trunc(opts.reconcileOverlapSec ?? DEFAULT_GMAIL_RECONCILE_OVERLAP_SEC),
    );
    this.reconcileDefaultLookbackSec = Math.max(
      60,
      Math.trunc(opts.reconcileDefaultLookbackSec ?? DEFAULT_GMAIL_RECONCILE_DEFAULT_LOOKBACK_SEC),
    );
    this.reconcileMaxLookbackSec = Math.max(
      this.reconcileDefaultLookbackSec,
      Math.trunc(opts.reconcileMaxLookbackSec ?? DEFAULT_GMAIL_RECONCILE_MAX_LOOKBACK_SEC),
    );
    this.attachmentTimeoutMs = Math.max(
      100,
      Math.min(60_000, Math.trunc(opts.attachmentTimeoutMs ?? DEFAULT_GMAIL_ATTACHMENT_TIMEOUT_MS)),
    );
    this.maxAttachmentBytes = Math.max(
      1024,
      Math.trunc(opts.maxAttachmentBytes ?? MAX_GMAIL_BODY_ATTACHMENT_BYTES),
    );
  }

  private computeRetryDelayMs(attempt: number, retryAfterHeader: string | null): number {
    if (this.retryBaseDelayMs <= 0) return 0;
    if (retryAfterHeader) {
      const parsedSec = Number(retryAfterHeader.trim());
      if (Number.isFinite(parsedSec) && parsedSec >= 0) {
        return Math.min(Math.round(parsedSec * 1000), DEFAULT_GMAIL_MAX_RETRY_DELAY_MS);
      }
    }
    return Math.min(this.retryBaseDelayMs * 2 ** attempt, DEFAULT_GMAIL_MAX_RETRY_DELAY_MS);
  }

  private async fetchWithTransientRetry(
    url: string,
    init: RequestInit,
  ): Promise<{ ok: true; response: Response } | { ok: false; status: number | null; error: string }> {
    const maxAttempts = 1 + this.maxRetries;
    let lastStatus: number | null = null;
    let lastError = 'Unknown Gmail API request failure';

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const res = await this.fetchImpl(url, init);
        if (res.ok || !TRANSIENT_GMAIL_HTTP_STATUSES.has(res.status)) {
          return { ok: true, response: res };
        }
        lastStatus = res.status;
        const bodyText = await res.text().catch(() => '');
        lastError = `HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`;
        if (attempt + 1 < maxAttempts) {
          const delayMs = this.computeRetryDelayMs(attempt, res.headers?.get?.('retry-after') ?? null);
          if (delayMs > 0) await this.sleep(delayMs);
        }
      } catch (err) {
        lastStatus = null;
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt + 1 < maxAttempts) {
          const delayMs = this.computeRetryDelayMs(attempt, null);
          if (delayMs > 0) await this.sleep(delayMs);
        }
      }
    }

    return { ok: false, status: lastStatus, error: lastError };
  }

  private async fetchProfileHistoryId(
    authHeaders: Record<string, string>,
  ): Promise<{ ok: true; historyId: string | null } | { ok: false; status: number | null; error: string }> {
    const fetched = await this.fetchWithTransientRetry(`${this.baseUrl}/users/me/profile`, {
      headers: authHeaders,
    });
    if (!fetched.ok) {
      return { ok: false, status: fetched.status, error: `Gmail profile lookup failed (${fetched.error})` };
    }
    const res = fetched.response;
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        error: `Gmail profile lookup failed (HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''})`,
      };
    }
    try {
      const profile = (await res.json()) as { historyId?: string | number } | null;
      return { ok: true, historyId: readHistoryIdValue(profile?.historyId) };
    } catch (err) {
      return {
        ok: false,
        status: res.status,
        error: `Gmail profile JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async fetchMessageDetail(
    messageId: string,
    opts: { authHeaders: Record<string, string>; fetchFull: boolean; fallbackThreadId?: string },
  ): Promise<
    | { kind: 'ok'; message: SyncedEmailMessage }
    | { kind: 'deleted' }
    | { kind: 'skipped_draft' }
    | { kind: 'failed'; error: string }
  > {
    const detailUrl = opts.fetchFull
      ? `${this.baseUrl}/users/me/messages/${encodeURIComponent(messageId)}?format=full`
      : `${this.baseUrl}/users/me/messages/${encodeURIComponent(messageId)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References&metadataHeaders=List-Unsubscribe`;

    const fetched = await this.fetchWithTransientRetry(detailUrl, { headers: opts.authHeaders });
    if (!fetched.ok) {
      return { kind: 'failed', error: `Gmail message ${messageId} detail failed (${fetched.error})` };
    }
    const detailRes = fetched.response;
    if (detailRes.status === 404) {
      return { kind: 'deleted' };
    }
    if (!detailRes.ok) {
      const bodyText = await detailRes.text().catch(() => '');
      return {
        kind: 'failed',
        error: `Gmail message ${messageId} detail failed (HTTP ${detailRes.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''})`,
      };
    }

    let detail: {
      id?: string;
      threadId?: string;
      labelIds?: string[];
      snippet?: string;
      internalDate?: string;
      payload?: GmailMimePart & { headers?: Array<{ name?: string; value?: string }> };
    };
    try {
      detail = (await detailRes.json()) as typeof detail;
    } catch (err) {
      return {
        kind: 'failed',
        error: `Gmail message ${messageId} detail JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (isGmailDraftLabelSet(detail.labelIds)) {
      return { kind: 'skipped_draft' };
    }

    const hdr = (name: string) =>
      detail.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';
    const fromVal = hdr('From');
    const toVal = hdr('To');
    const subjectVal = normalizeInboundText(hdr('Subject'));
    const rfcMessageId = normalizeRfcHeaderToken(hdr('Message-ID'), 512);
    const inReplyTo = normalizeRfcHeaderToken(hdr('In-Reply-To'), 512);
    const references = parseRfcReferencesHeader(hdr('References'));
    const listUnsubscribe = normalizeRfcHeaderToken(hdr('List-Unsubscribe'), 1024);
    const toEmails = toVal
      .split(',')
      .map((s) => normalizeAddr(s))
      .filter((s) => s.includes('@'));
    const isSent = hasGmailLabel(detail.labelIds, 'SENT');
    const resolvedMessageId = detail.id || messageId;
    const resolvedBody = await resolveGmailMessageBody({
      payload: detail.payload,
      snippet: detail.snippet ?? null,
      fetchFull: opts.fetchFull,
      maxAttachmentBytes: this.maxAttachmentBytes,
      fetchAttachment: async (attachmentId) => {
        const attUrl = `${this.baseUrl}/users/me/messages/${encodeURIComponent(resolvedMessageId)}/attachments/${encodeURIComponent(attachmentId)}`;
        const attFetched = await this.fetchWithTransientRetry(attUrl, {
          headers: opts.authHeaders,
          signal: AbortSignal.timeout(this.attachmentTimeoutMs),
        });
        if (!attFetched.ok) {
          return { kind: 'failed', error: attFetched.error };
        }
        const attRes = attFetched.response;
        if (!attRes.ok) {
          const errText = await attRes.text().catch(() => '');
          return {
            kind: 'failed',
            error: `HTTP ${attRes.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`,
          };
        }
        try {
          const attBody = (await attRes.json()) as { data?: string; size?: number } | null;
          if (!attBody || typeof attBody.data !== 'string' || attBody.data.length === 0) {
            return { kind: 'failed', error: 'Gmail attachment response missing base64url data' };
          }
          return { kind: 'ok', data: attBody.data };
        } catch (err) {
          return { kind: 'failed', error: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    const bodyOutcome =
      resolvedBody.kind === 'resolved'
        ? resolvedBody
        : {
            bodyText: detail.snippet ? normalizeInboundText(detail.snippet) : null,
            bodyAvailable: false,
            bodyOmittedByPrivacyTier: !opts.fetchFull,
            contentStatus: 'retrieval_failed' as MailContentStatus,
          };
    const parsedTs = detail.internalDate ? Number(detail.internalDate) : Number.NaN;

    return {
      kind: 'ok',
      message: {
        externalMessageId: resolvedMessageId,
        threadId: detail.threadId ?? opts.fallbackThreadId ?? null,
        rfcMessageId,
        inReplyTo,
        ...(references ? { references } : {}),
        ...(listUnsubscribe ? { listUnsubscribe } : {}),
        direction: isSent ? 'outbound' : 'inbound',
        fromEmail: fromVal ? normalizeAddr(fromVal) : 'unknown@example.com',
        toEmails,
        subject: subjectVal || '(no subject)',
        bodyText: bodyOutcome.bodyText,
        bodyAvailable: bodyOutcome.bodyAvailable,
        bodyOmittedByPrivacyTier: bodyOutcome.bodyOmittedByPrivacyTier,
        contentStatus: bodyOutcome.contentStatus,
        occurredAt: Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : this.now().toISOString(),
      },
    };
  }

  async sync(
    cursor: Record<string, unknown>,
    opts: { accessToken?: string; maxMessages?: number; privacyTier?: MailboxPrivacyTier } = {},
  ): Promise<MailboxSyncResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Gmail sync requires a runtime token resolved from connect_binding_ref');
    }

    const maxMessages = Math.max(1, Math.trunc(opts.maxMessages ?? 50));
    const nowIso = this.now().toISOString();
    const fetchFull = opts.privacyTier === 'full_content';
    const authHeaders = { authorization: `Bearer ${opts.accessToken}`, accept: 'application/json' };

    let safeHistoryId = readHistoryIdValue(cursor.historyId);
    const initialPendingIds = readUniqueStringArray(cursor.pendingMessageIds);
    let targetHistoryId =
      readHistoryIdValue(cursor.gmailReconcileTargetHistoryId) ??
      readHistoryIdValue(cursor.pendingTargetHistoryId);
    let hasStaleTargetHistoryId = Boolean(targetHistoryId);
    let activeHistoryPageToken = readNonEmptyString(cursor.historyPageToken);
    let activeReconciliationPageToken =
      readNonEmptyString(cursor.gmailReconcileNextPageToken) ??
      readNonEmptyString(cursor.reconciliationPageToken);
    let reconciliationRequired =
      cursor.reconciliationRequired === true ||
      cursor.gmailReconcilePending === true ||
      Boolean(activeReconciliationPageToken);
    let activeReconciliationQuery = readNonEmptyString(cursor.reconciliationQuery);
    let reconciliationPagesFetched = Math.max(
      readNonNegativeInt(cursor.gmailReconcilePagesProcessed),
      readNonNegativeInt(cursor.reconciliationPagesFetched),
    );
    let reconciliationPagesThisTick = 0;

    let mode: GmailSyncMode;
    if (reconciliationRequired || activeReconciliationPageToken) {
      if (activeReconciliationPageToken && targetHistoryId) {
        mode = {
          kind: 'messages_reconcile',
          pageToken: activeReconciliationPageToken,
        };
      } else if (initialPendingIds.length > 0 && targetHistoryId) {
        mode = { kind: 'drain_only' };
      } else {
        activeReconciliationPageToken = null;
        reconciliationPagesFetched = 0;
        mode = {
          kind: 'messages_reconcile',
          pageToken: null,
        };
      }
    } else if (activeHistoryPageToken) {
      if (safeHistoryId) {
        mode = { kind: 'history', startHistoryId: safeHistoryId, pageToken: activeHistoryPageToken };
      } else {
        reconciliationRequired = true;
        activeHistoryPageToken = null;
        mode = { kind: 'messages_reconcile', pageToken: null };
      }
    } else if (initialPendingIds.length > 0) {
      mode = { kind: 'drain_only' };
    } else if (safeHistoryId) {
      mode = { kind: 'history', startHistoryId: safeHistoryId, pageToken: null };
    } else {
      mode = { kind: 'initial_seed' };
    }

    const messages: SyncedEmailMessage[] = [];
    const seenIds = new Set<string>();
    const unresolvedIds: string[] = [];
    const unresolvedSet = new Set<string>();
    let failedDetailCount = 0;
    let profileFailed = false;
    let lastError: string | null = null;
    let liveCatchUpRequired = false;
    let liveCatchUpCompleted = false;

    const addUnresolved = (id: string) => {
      if (!unresolvedSet.has(id)) {
        unresolvedSet.add(id);
        unresolvedIds.push(id);
      }
    };

    for (const pendingId of initialPendingIds) {
      if (seenIds.has(pendingId)) continue;
      seenIds.add(pendingId);
      if (messages.length + failedDetailCount >= maxMessages) {
        addUnresolved(pendingId);
        continue;
      }
      const detail = await this.fetchMessageDetail(pendingId, { authHeaders, fetchFull });
      if (detail.kind === 'ok') {
        messages.push(detail.message);
      } else if (detail.kind === 'deleted' || detail.kind === 'skipped_draft') {
        continue;
      } else {
        failedDetailCount += 1;
        lastError = detail.error;
        addUnresolved(pendingId);
      }
    }

    let pagesFetched = 0;
    let hasMadeProgress = messages.length > 0;
    let switchedToReconcile = false;
    let hasResetExpiredPageToken = false;

    // After draining pending IDs cleanly, advance the working watermark and catch up on
    // any replies received during the outage before allowing syncHealth to flip healthy.
    if (mode.kind === 'drain_only' && failedDetailCount === 0 && unresolvedIds.length === 0) {
      const advancedHistoryId = pickHigherHistoryId(safeHistoryId, targetHistoryId);
      reconciliationRequired = false;
      activeReconciliationPageToken = null;
      activeReconciliationQuery = null;
      reconciliationPagesFetched = 0;
      hasMadeProgress = true;
      if (advancedHistoryId) {
        safeHistoryId = advancedHistoryId;
        targetHistoryId = null;
        liveCatchUpRequired = true;
        mode = { kind: 'history', startHistoryId: safeHistoryId, pageToken: null };
      } else {
        mode = { kind: 'initial_seed' };
      }
    }

    while (
      mode.kind !== 'drain_only' &&
      pagesFetched < this.maxPagesPerSync &&
      messages.length + failedDetailCount < maxMessages &&
      failedDetailCount === 0 &&
      unresolvedIds.length === 0
    ) {
      const remaining = maxMessages - (messages.length + failedDetailCount);

      // Snapshot /users/me/profile BEFORE listing page 1 so messages arriving during
      // listing cannot slip into a gap between messages.list and profile.
      if (
        (mode.kind === 'initial_seed' || (mode.kind === 'messages_reconcile' && !mode.pageToken)) &&
        !targetHistoryId
      ) {
        const profile = await this.fetchProfileHistoryId(authHeaders);
        if (!profile.ok) {
          profileFailed = true;
          if (mode.kind === 'messages_reconcile') {
            reconciliationRequired = true;
          }
          lastError = profile.error;
          break;
        }
        if (!profile.historyId) {
          profileFailed = true;
          if (mode.kind === 'messages_reconcile') {
            reconciliationRequired = true;
          }
          lastError = 'Gmail profile response omitted historyId';
          break;
        }
        targetHistoryId = pickHigherHistoryId(targetHistoryId, profile.historyId);
      }

      let requestUrl: string;
      if (mode.kind === 'history') {
        const pageSize = Math.max(1, Math.min(500, maxMessages));
        requestUrl = `${this.baseUrl}/users/me/history?startHistoryId=${encodeURIComponent(mode.startHistoryId)}&maxResults=${pageSize}`;
        if (mode.pageToken) {
          requestUrl += `&pageToken=${encodeURIComponent(mode.pageToken)}`;
        }
      } else if (mode.kind === 'initial_seed') {
        const pageSize = Math.max(1, Math.min(100, remaining));
        requestUrl = `${this.baseUrl}/users/me/messages?maxResults=${pageSize}`;
      } else {
        if (!activeReconciliationQuery) {
          activeReconciliationQuery = buildGmailReconciliationQuery(cursor, this.now(), {
            overlapSec: this.reconcileOverlapSec,
            defaultLookbackSec: this.reconcileDefaultLookbackSec,
            maxLookbackSec: this.reconcileMaxLookbackSec,
          });
        }
        const pageSize = Math.max(1, Math.min(100, remaining));
        requestUrl = `${this.baseUrl}/users/me/messages?maxResults=${pageSize}&q=${encodeURIComponent(activeReconciliationQuery)}`;
        if (mode.pageToken) {
          requestUrl += `&pageToken=${encodeURIComponent(mode.pageToken)}`;
        }
      }

      const fetched = await this.fetchWithTransientRetry(requestUrl, { headers: authHeaders });
      if (!fetched.ok) {
        if (
          mode.kind === 'initial_seed' ||
          (mode.kind === 'messages_reconcile' && !mode.pageToken && !hasStaleTargetHistoryId)
        ) {
          targetHistoryId = null;
          activeReconciliationQuery = null;
        }
        if (hasMadeProgress || pagesFetched > 0 || switchedToReconcile) {
          lastError = `Gmail API sync failed (${fetched.error})`;
          failedDetailCount += 1;
          break;
        }
        throw new Error(`Gmail API sync failed (${fetched.error})`);
      }

      const res = fetched.response;
      if (mode.kind === 'history' && res.status === 404) {
        reconciliationRequired = true;
        activeHistoryPageToken = null;
        activeReconciliationPageToken = null;
        activeReconciliationQuery = null;
        reconciliationPagesFetched = 0;
        targetHistoryId = null;
        hasStaleTargetHistoryId = false;
        liveCatchUpRequired = false;
        switchedToReconcile = true;
        mode = { kind: 'messages_reconcile', pageToken: null };
        continue;
      }

      const isExpiredPageToken =
        (mode.kind === 'messages_reconcile' &&
          Boolean(mode.pageToken) &&
          (res.status === 400 || res.status === 410)) ||
        (mode.kind === 'history' &&
          Boolean(mode.pageToken) &&
          (res.status === 400 || res.status === 410));

      if (isExpiredPageToken) {
        const errText = await res.text().catch(() => '');
        reconciliationRequired = true;
        activeHistoryPageToken = null;
        activeReconciliationPageToken = null;
        activeReconciliationQuery = null;
        reconciliationPagesFetched = 0;
        targetHistoryId = null;
        hasStaleTargetHistoryId = false;
        liveCatchUpRequired = false;
        switchedToReconcile = true;
        if (!hasResetExpiredPageToken) {
          hasResetExpiredPageToken = true;
          mode = { kind: 'messages_reconcile', pageToken: null };
          continue;
        }
        lastError = `Gmail API sync failed (${res.status}): ${errText}`;
        failedDetailCount += 1;
        break;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (
          mode.kind === 'initial_seed' ||
          (mode.kind === 'messages_reconcile' && !mode.pageToken && !hasStaleTargetHistoryId)
        ) {
          targetHistoryId = null;
          activeReconciliationQuery = null;
        }
        if (hasMadeProgress || pagesFetched > 0 || switchedToReconcile) {
          lastError = `Gmail API sync failed (${res.status}): ${errText}`;
          failedDetailCount += 1;
          break;
        }
        throw new Error(`Gmail API sync failed (${res.status}): ${errText}`);
      }

      pagesFetched += 1;
      const body = (await res.json()) as GmailListResponse;
      const returnedHistoryId = readHistoryIdValue(body.historyId);
      if (returnedHistoryId) {
        targetHistoryId = pickHigherHistoryId(targetHistoryId, returnedHistoryId);
      }

      const nextPageToken = readNonEmptyString(body.nextPageToken);
      if (mode.kind === 'history') {
        activeHistoryPageToken = nextPageToken;
      } else if (mode.kind === 'initial_seed') {
        // Initial seed captures one bounded recent page and relies on profile.historyId going forward.
        activeReconciliationPageToken = null;
      } else {
        reconciliationPagesFetched += 1;
        reconciliationPagesThisTick += 1;
        // maxReconciliationPages is strictly a per-tick processing budget; never discard nextPageToken.
        activeReconciliationPageToken = nextPageToken;
      }

      const rawCandidates: GmailRawCandidate[] =
        mode.kind === 'history'
          ? (body.history ?? []).flatMap((h) =>
              (h.messagesAdded ?? [])
                .map((a) => a.message)
                .filter((m): m is NonNullable<typeof m> => Boolean(m?.id)),
            )
          : (body.messages ?? []);

      for (const m of rawCandidates) {
        const id = readNonEmptyString(m?.id);
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);

        // Exclude Gmail DRAFT messages before cap/ingestion across all sync paths while still advancing cursors.
        if (isGmailDraftLabelSet(m.labelIds)) {
          hasMadeProgress = true;
          continue;
        }

        if (messages.length + failedDetailCount >= maxMessages) {
          addUnresolved(id);
          continue;
        }

        if (m.from) {
          const parsedTs = m.internalDate ? Number(m.internalDate) : Number.NaN;
          const hasRealBody = typeof m.bodyText === 'string' && m.bodyText.trim().length > 0;
          const inlineRawBody = hasRealBody ? m.bodyText! : (m.snippet ?? null);
          const inlineBodyText = inlineRawBody !== null ? normalizeInboundText(inlineRawBody) : null;
          const inlineBodyAvailable = fetchFull && hasRealBody;
          const inlineBodyOmittedByPrivacyTier = !fetchFull;
          const inlineContentStatus: MailContentStatus = !fetchFull
            ? 'privacy_redacted'
            : hasRealBody
              ? 'complete'
              : 'snippet_only';
          messages.push({
            externalMessageId: id,
            threadId: m.threadId ?? null,
            rfcMessageId: normalizeRfcHeaderToken(m.rfcMessageId, 512),
            inReplyTo: normalizeRfcHeaderToken(m.inReplyTo, 512),
            direction: m.direction ?? (hasGmailLabel(m.labelIds, 'SENT') ? 'outbound' : 'inbound'),
            fromEmail: m.from,
            toEmails: m.to ?? [],
            subject: m.subject ?? '(no subject)',
            bodyText: inlineBodyText,
            bodyAvailable: inlineBodyAvailable,
            bodyOmittedByPrivacyTier: inlineBodyOmittedByPrivacyTier,
            contentStatus: inlineContentStatus,
            occurredAt: Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : nowIso,
          });
          hasMadeProgress = true;
          continue;
        }

        const detail = await this.fetchMessageDetail(id, {
          authHeaders,
          fetchFull,
          fallbackThreadId: m.threadId,
        });
        if (detail.kind === 'ok') {
          messages.push(detail.message);
          hasMadeProgress = true;
        } else if (detail.kind === 'deleted' || detail.kind === 'skipped_draft') {
          hasMadeProgress = true;
          continue;
        } else {
          failedDetailCount += 1;
          lastError = detail.error;
          addUnresolved(id);
        }
      }

      if (failedDetailCount > 0 || unresolvedIds.length > 0 || profileFailed) {
        break;
      }

      if (mode.kind === 'initial_seed') {
        break;
      }

      if (mode.kind === 'history') {
        if (!activeHistoryPageToken) {
          if (liveCatchUpRequired) {
            liveCatchUpCompleted = true;
          }
          break;
        }
        mode = { ...mode, pageToken: activeHistoryPageToken };
        continue;
      }

      if (!activeReconciliationPageToken) {
        reconciliationRequired = false;
        activeReconciliationQuery = null;
        reconciliationPagesFetched = 0;
        if (hasStaleTargetHistoryId && targetHistoryId) {
          safeHistoryId = pickHigherHistoryId(safeHistoryId, targetHistoryId);
          targetHistoryId = null;
          hasStaleTargetHistoryId = false;
          hasMadeProgress = true;
          liveCatchUpRequired = true;
          mode = { kind: 'history', startHistoryId: safeHistoryId!, pageToken: null };
          continue;
        }
        break;
      }

      if (reconciliationPagesThisTick >= this.maxReconciliationPages) {
        break;
      }

      mode = { kind: 'messages_reconcile', pageToken: activeReconciliationPageToken };
    }

    const wasDegraded = cursor.syncHealth === 'degraded';
    const liveCatchUpPending = liveCatchUpRequired && !liveCatchUpCompleted;
    const reconciliationIncomplete = reconciliationRequired || Boolean(activeReconciliationPageToken);
    const hasPendingContinuation = Boolean(activeHistoryPageToken) || Boolean(activeReconciliationPageToken);
    const isDegraded =
      failedDetailCount > 0 || profileFailed || liveCatchUpPending || reconciliationIncomplete;
    const hasPendingWork =
      unresolvedIds.length > 0 ||
      hasPendingContinuation ||
      reconciliationIncomplete ||
      profileFailed ||
      liveCatchUpPending ||
      (pagesFetched === 0 && mode.kind !== 'drain_only');

    const nextCursor: Record<string, unknown> = {
      ...cursor,
      lastSyncAttemptAt: nowIso,
    };

    if (!isDegraded && !hasPendingWork) {
      const committedHistoryId = pickHigherHistoryId(safeHistoryId, targetHistoryId);
      nextCursor.lastSyncedAt = nowIso;
      nextCursor.lastHealthySyncAt = nowIso;
      nextCursor.syncHealth = 'healthy';
      if (committedHistoryId) {
        nextCursor.historyId = committedHistoryId;
      } else {
        delete nextCursor.historyId;
      }
      delete nextCursor.historyPageToken;
      delete nextCursor.pendingMessageIds;
      delete nextCursor.pendingTargetHistoryId;
      delete nextCursor.reconciliationRequired;
      delete nextCursor.reconciliationPageToken;
      delete nextCursor.reconciliationQuery;
      delete nextCursor.reconciliationPagesFetched;
      delete nextCursor.gmailReconcilePending;
      delete nextCursor.gmailReconcileNextPageToken;
      delete nextCursor.gmailReconcileTargetHistoryId;
      delete nextCursor.gmailReconcilePagesProcessed;
      delete nextCursor.pendingPages;
      delete nextCursor.hasPendingPages;
      delete nextCursor.liveCatchUpPending;
      delete nextCursor.lastSyncError;
      delete nextCursor.reconsentRequired;
      delete nextCursor.missingScopes;
      return { messages, nextCursor, optOutBodyDetectionAvailable: fetchFull };
    }

    // Never advance historyId past unresolved messages, unconsumed pages, or failed reconciliation.
    if (safeHistoryId) {
      nextCursor.historyId = safeHistoryId;
    } else {
      delete nextCursor.historyId;
    }

    if (unresolvedIds.length > 0) {
      nextCursor.pendingMessageIds = unresolvedIds;
    } else {
      delete nextCursor.pendingMessageIds;
    }

    if (activeHistoryPageToken) {
      nextCursor.historyPageToken = activeHistoryPageToken;
    } else {
      delete nextCursor.historyPageToken;
    }

    if (targetHistoryId) {
      nextCursor.pendingTargetHistoryId = targetHistoryId;
    } else {
      delete nextCursor.pendingTargetHistoryId;
    }

    if (reconciliationIncomplete) {
      nextCursor.reconciliationRequired = true;
      nextCursor.gmailReconcilePending = true;
      if (targetHistoryId) {
        nextCursor.gmailReconcileTargetHistoryId = targetHistoryId;
      } else {
        delete nextCursor.gmailReconcileTargetHistoryId;
      }
    } else {
      delete nextCursor.reconciliationRequired;
      delete nextCursor.gmailReconcilePending;
      delete nextCursor.gmailReconcileTargetHistoryId;
    }

    if (activeReconciliationPageToken) {
      nextCursor.reconciliationPageToken = activeReconciliationPageToken;
      nextCursor.gmailReconcileNextPageToken = activeReconciliationPageToken;
    } else {
      delete nextCursor.reconciliationPageToken;
      delete nextCursor.gmailReconcileNextPageToken;
    }

    if (reconciliationIncomplete && activeReconciliationQuery) {
      nextCursor.reconciliationQuery = activeReconciliationQuery;
    } else {
      delete nextCursor.reconciliationQuery;
    }

    if (reconciliationIncomplete && reconciliationPagesFetched > 0) {
      nextCursor.reconciliationPagesFetched = reconciliationPagesFetched;
      nextCursor.gmailReconcilePagesProcessed = reconciliationPagesFetched;
    } else {
      delete nextCursor.reconciliationPagesFetched;
      delete nextCursor.gmailReconcilePagesProcessed;
    }

    if (hasPendingContinuation) {
      nextCursor.pendingPages = true;
      nextCursor.hasPendingPages = true;
    } else {
      delete nextCursor.pendingPages;
      delete nextCursor.hasPendingPages;
    }

    if (liveCatchUpPending) {
      nextCursor.liveCatchUpPending = true;
    } else {
      delete nextCursor.liveCatchUpPending;
    }

    if (isDegraded || wasDegraded) {
      nextCursor.syncHealth = 'degraded';
      nextCursor.lastSyncError =
        lastError ??
        (reconciliationIncomplete
          ? 'gmail_reconcile_incomplete'
          : liveCatchUpPending
            ? 'Gmail live history catch-up pending after recovery'
            : readNonEmptyString(cursor.lastSyncError) ?? 'Gmail mailbox sync degraded');
    } else {
      nextCursor.lastSyncedAt = nowIso;
      nextCursor.syncHealth = 'healthy';
      delete nextCursor.lastSyncError;
      delete nextCursor.reconsentRequired;
      delete nextCursor.missingScopes;
    }

    return { messages, nextCursor, optOutBodyDetectionAvailable: fetchFull };
  }

  async send(
    input: RepOutboundEmailInput,
    opts: { accessToken?: string } = {},
  ): Promise<RepOutboundResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Gmail send requires a runtime token resolved from connect_binding_ref');
    }
    const extraHeaders = sanitizeOutboundHeaders(input.headers);
    const { mime: mimeMessage, messageId } = buildRepOutboundMimeMessage(input, extraHeaders, 'gm');
    const raw = Buffer.from(mimeMessage, 'utf8').toString('base64url');

    const threadId =
      input.threadId !== undefined ? assertSafeHeaderValue(input.threadId, 'Thread-Id').trim() || undefined : undefined;
    const res = await this.fetchImpl(`${this.baseUrl}/users/me/messages/send`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ raw, ...(threadId ? { threadId } : {}) }),
    });
    if (!res.ok) throw new Error(`Gmail API send failed (${res.status}): ${await res.text()}`);
    const out = (await res.json()) as { id: string; threadId?: string };
    return {
      provider: 'gmail',
      externalMessageId: out.id,
      threadId: out.threadId ?? threadId ?? null,
      rfcMessageId: messageId,
    };
  }
}

const MAX_M365_DELTA_PAGES = 5;
const MAX_M365_PAGE_SIZE = 50;
const ARCHWAY_M365_RFC_MSG_ID_RE = /^<acrm\.m365\.[0-9a-f]{32}@[^>]+>$/i;

/**
 * Explicit Microsoft Graph message fields requested via `$select` on delta sync.
 * Graph omits `internetMessageHeaders` unless `$select` explicitly requests it.
 */
export const M365_DELTA_BASE_SELECT_FIELDS = [
  'id',
  'subject',
  'from',
  'toRecipients',
  'ccRecipients',
  'bccRecipients',
  'receivedDateTime',
  'sentDateTime',
  'conversationId',
  'internetMessageId',
  'internetMessageHeaders',
  'bodyPreview',
  'isDraft',
  'isRead',
  'parentFolderId',
] as const;

export function buildM365DeltaSelect(fullContent = false): string {
  return fullContent
    ? [...M365_DELTA_BASE_SELECT_FIELDS, 'body'].join(',')
    : M365_DELTA_BASE_SELECT_FIELDS.join(',');
}

function buildDeterministicM365RfcMessageId(
  input: Pick<RepOutboundEmailInput, 'fromEmail' | 'idempotencyKey'>,
): string {
  const fromNorm = normalizeAddr(input.fromEmail);
  const rawDomain = fromNorm.split('@')[1] ?? 'archway.local';
  const safeDomain =
    rawDomain
      .toLowerCase()
      .replace(/[^a-z0-9.-]/g, '')
      .replace(/^\.+|\.+$/g, '') || 'archway.local';
  const digest = createHash('sha256')
    .update(`${fromNorm}\n${input.idempotencyKey.trim()}`)
    .digest('hex')
    .slice(0, 32);
  return `<acrm.m365.${digest}@${safeDomain}>`;
}

function normalizeRfcMessageId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return null;
  const wrapped = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed : `<${trimmed.replace(/^<+|>+$/g, '')}>`;
  if (wrapped.length < 4 || !wrapped.includes('@')) return null;
  return ARCHWAY_M365_RFC_MSG_ID_RE.test(wrapped) ? wrapped.toLowerCase() : wrapped;
}

function withRemainingTop(url: string, remaining: number): string {
  const pageSize = Math.max(1, Math.min(MAX_M365_PAGE_SIZE, remaining));
  return url.replace(/([?&]\$top=)\d+/i, (_match, prefix: string) => `${prefix}${pageSize}`);
}

export interface Microsoft365GraphAdapterOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Injectable clock for deterministic cursor timestamps in tests. */
  now?: () => Date;
}

interface M365FolderDeltaResult {
  messages: SyncedEmailMessage[];
  completedDeltaLink: string | null;
  pendingNextLink: string | null;
  missingCheckpoint: boolean;
  deltaReset: boolean;
  resetError: string | null;
  removedCount: number;
  skippedCount: number;
}

/**
 * Adapter 2: Microsoft 365 / Outlook (Microsoft Graph v1.0).
 */
export class Microsoft365GraphAdapter implements RepMailboxAdapter {
  readonly provider = 'm365' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(opts: Microsoft365GraphAdapterOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  private async syncFolderDelta(
    startUrl: string,
    freshBaseUrl: string,
    direction: 'inbound' | 'outbound',
    opts: {
      accessToken: string;
      maxMessages: number;
      fullContent: boolean;
      usedSavedCheckpoint: boolean;
      allowNotFound?: boolean;
    },
  ): Promise<M365FolderDeltaResult> {
    const messages: SyncedEmailMessage[] = [];
    let nextUrl: string | null = startUrl;
    let completedDeltaLink: string | null = null;
    let pendingNextLink: string | null = null;
    let missingCheckpoint = false;
    let deltaReset = false;
    let resetError: string | null = null;
    let hasResetFolder = false;
    let usingSavedCheckpoint = opts.usedSavedCheckpoint;
    let removedCount = 0;
    let skippedCount = 0;
    let pages = 0;

    while (nextUrl && pages < MAX_M365_DELTA_PAGES && messages.length < opts.maxMessages) {
      pages += 1;
      const currentPageUrl = nextUrl;
      const remaining = opts.maxMessages - messages.length;
      const pageSize = Math.max(1, Math.min(MAX_M365_PAGE_SIZE, remaining));
      const requestUrl = withRemainingTop(currentPageUrl, pageSize);
      let res: Response;
      try {
        res = await this.fetchImpl(requestUrl, {
          headers: {
            authorization: `Bearer ${opts.accessToken}`,
            accept: 'application/json',
            prefer: `odata.maxpagesize=${pageSize}`,
          },
        });
      } catch (err) {
        if (deltaReset) {
          resetError = err instanceof Error ? err.message : String(err);
          completedDeltaLink = null;
          pendingNextLink = null;
          break;
        }
        throw err;
      }
      if (!res.ok) {
        if (opts.allowNotFound && res.status === 404) {
          return {
            messages,
            completedDeltaLink,
            pendingNextLink,
            missingCheckpoint: false,
            deltaReset,
            resetError,
            removedCount,
            skippedCount,
          };
        }
        const errBody = await res.text();
        if (isM365ExpiredDeltaError(res.status, errBody)) {
          // Clear expired delta/continuation cursor and immediately execute a fresh resumable
          // folder delta sync once per call (idempotent via provider message IDs).
          deltaReset = true;
          completedDeltaLink = null;
          pendingNextLink = null;
          if (!hasResetFolder && (usingSavedCheckpoint || pages > 1)) {
            hasResetFolder = true;
            usingSavedCheckpoint = false;
            nextUrl = freshBaseUrl;
            // Do not count the rejected expired-cursor request against the page budget.
            pages = Math.max(0, pages - 1);
            continue;
          }
          resetError = `Microsoft Graph sync failed (${res.status}): ${errBody}`;
          break;
        }
        if (deltaReset) {
          // Preserve the cleared cursor state so the caller persists the reset and never reuses
          // the expired deltaLink on the next tick.
          completedDeltaLink = null;
          pendingNextLink = null;
          resetError = `Microsoft Graph sync failed (${res.status}): ${errBody}`;
          break;
        }
        throw new Error(`Microsoft Graph sync failed (${res.status}): ${errBody}`);
      }
      const body = (await res.json()) as {
        '@odata.deltaLink'?: string;
        '@odata.nextLink'?: string;
        value?: Array<{
          id?: string;
          '@removed'?: unknown;
          conversationId?: string;
          internetMessageId?: string;
          internetMessageHeaders?: Array<{ name?: string; value?: string }>;
          subject?: string;
          bodyPreview?: string;
          body?: { contentType?: string; content?: string };
          receivedDateTime?: string;
          sentDateTime?: string;
          from?: { emailAddress?: { address?: string } };
          toRecipients?: Array<{ emailAddress?: { address?: string } }>;
        }>;
      };

      const rawItems = Array.isArray(body.value) ? body.value : [];
      let truncated = false;

      for (const m of rawItems) {
        if (!m || typeof m !== 'object') {
          skippedCount += 1;
          continue;
        }
        if (m['@removed'] !== undefined && m['@removed'] !== null) {
          removedCount += 1;
          continue;
        }
        const id = readNonEmptyString(m.id);
        const fromAddress = readNonEmptyString(m.from?.emailAddress?.address);
        if (!id || !fromAddress) {
          skippedCount += 1;
          continue;
        }
        if (messages.length >= opts.maxMessages) {
          truncated = true;
          break;
        }

        const resolvedBody = resolveM365MessageBody({
          body: m.body ?? null,
          bodyPreview: m.bodyPreview ?? null,
          fullContent: opts.fullContent,
        });
        const rawInternetMessageId = readNonEmptyString(m.internetMessageId);
        const rfcMessageId =
          (rawInternetMessageId ? normalizeRfcMessageId(rawInternetMessageId) : null) ??
          normalizeRfcHeaderToken(m.internetMessageId, 512);
        const m365InReplyTo = normalizeRfcHeaderToken(
          m.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === 'in-reply-to')?.value,
          512,
        );
        const m365References = parseRfcReferencesHeader(
          m.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === 'references')?.value,
        );
        const m365ListUnsubscribe = normalizeRfcHeaderToken(
          m.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === 'list-unsubscribe')?.value,
          1024,
        );
        const threadId = readNonEmptyString(m.conversationId);
        const externalMessageId = direction === 'outbound' && rfcMessageId ? rfcMessageId : id;
        messages.push({
          externalMessageId,
          rfcMessageId,
          threadId,
          inReplyTo: m365InReplyTo,
          ...(m365References ? { references: m365References } : {}),
          ...(m365ListUnsubscribe ? { listUnsubscribe: m365ListUnsubscribe } : {}),
          direction,
          fromEmail: fromAddress,
          toEmails: (m.toRecipients ?? []).map((r) => r.emailAddress?.address ?? '').filter(Boolean),
          subject: normalizeInboundText(m.subject ?? '(no subject)'),
          bodyText: resolvedBody.bodyText,
          bodyAvailable: resolvedBody.bodyAvailable,
          bodyOmittedByPrivacyTier: resolvedBody.bodyOmittedByPrivacyTier,
          contentStatus: resolvedBody.contentStatus,
          occurredAt:
            (direction === 'outbound' ? m.sentDateTime ?? m.receivedDateTime : m.receivedDateTime ?? m.sentDateTime) ??
            this.now().toISOString(),
        });
      }

      if (truncated) {
        // Never advance the completed checkpoint past a page whose tail was discarded by maxMessages.
        completedDeltaLink = null;
        pendingNextLink = currentPageUrl;
        nextUrl = null;
        break;
      }

      const returnedDeltaLink = readNonEmptyString(body['@odata.deltaLink']);
      const returnedNextLink = readNonEmptyString(body['@odata.nextLink']);

      if (returnedDeltaLink && !isM365ContinuationLink(returnedDeltaLink)) {
        completedDeltaLink = returnedDeltaLink;
        pendingNextLink = null;
        nextUrl = null;
      } else if (returnedNextLink || (returnedDeltaLink && isM365ContinuationLink(returnedDeltaLink))) {
        const continuation = returnedNextLink ?? returnedDeltaLink!;
        completedDeltaLink = null;
        pendingNextLink = continuation;
        nextUrl = continuation;
      } else {
        completedDeltaLink = null;
        pendingNextLink = null;
        missingCheckpoint = true;
        nextUrl = null;
      }
    }

    return {
      messages,
      completedDeltaLink,
      pendingNextLink,
      missingCheckpoint,
      deltaReset,
      resetError,
      removedCount,
      skippedCount,
    };
  }

  async sync(
    cursor: Record<string, unknown>,
    opts: { accessToken?: string; maxMessages?: number; privacyTier?: MailboxPrivacyTier } = {},
  ): Promise<MailboxSyncResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'M365 Graph sync requires a runtime token resolved from connect_binding_ref');
    }
    const maxMessages = Math.max(1, Math.trunc(opts.maxMessages ?? MAX_M365_PAGE_SIZE));
    const initialPageSize = Math.min(MAX_M365_PAGE_SIZE, maxMessages);
    const fullContent = opts.privacyTier === 'full_content';

    const rawInboxDelta =
      readNonEmptyString(cursor.inboxDeltaLink) ?? readNonEmptyString(cursor.deltaLink);
    const rawSentDelta = readNonEmptyString(cursor.sentDeltaLink);
    const legacyInboxNext = rawInboxDelta && isM365ContinuationLink(rawInboxDelta) ? rawInboxDelta : null;
    const legacySentNext = rawSentDelta && isM365ContinuationLink(rawSentDelta) ? rawSentDelta : null;

    const priorInboxDelta = legacyInboxNext ? null : rawInboxDelta;
    const priorSentDelta = legacySentNext ? null : rawSentDelta;

    const rawM365Next = readNonEmptyString(cursor.m365NextLink);
    const rawSentNext = readNonEmptyString(cursor.sentNextLink);
    const priorInboxNext =
      readNonEmptyString(cursor.inboxNextLink) ??
      (rawM365Next && rawM365Next !== rawSentNext ? rawM365Next : null) ??
      legacyInboxNext;
    const priorSentNext = rawSentNext ?? legacySentNext;

    const selectParam = buildM365DeltaSelect(fullContent);
    const freshInboxUrl = `${this.baseUrl}/me/mailFolders/inbox/messages/delta?$top=${initialPageSize}&$select=${selectParam}`;
    const freshSentUrl = `${this.baseUrl}/me/mailFolders/sentitems/messages/delta?$top=${initialPageSize}&$select=${selectParam}`;
    const inboxUrl = priorInboxNext ?? priorInboxDelta ?? freshInboxUrl;
    const sentUrl = priorSentNext ?? priorSentDelta ?? freshSentUrl;

    const inboxOut = await this.syncFolderDelta(inboxUrl, freshInboxUrl, 'inbound', {
      accessToken: opts.accessToken,
      maxMessages,
      fullContent,
      usedSavedCheckpoint: Boolean(priorInboxNext || priorInboxDelta),
    });
    const sentOut = await this.syncFolderDelta(sentUrl, freshSentUrl, 'outbound', {
      accessToken: opts.accessToken,
      maxMessages,
      fullContent,
      usedSavedCheckpoint: Boolean(priorSentNext || priorSentDelta),
      allowNotFound: true,
    });

    const seen = new Set<string>();
    const messages: SyncedEmailMessage[] = [];
    for (const msg of [...inboxOut.messages, ...sentOut.messages]) {
      if (seen.has(msg.externalMessageId)) continue;
      seen.add(msg.externalMessageId);
      messages.push(msg);
    }

    const nowIso = this.now().toISOString();
    // Never fall back to an expired deltaLink after a 410/syncStateNotFound reset!
    const inboxCompleted = inboxOut.completedDeltaLink ?? (inboxOut.deltaReset ? null : priorInboxDelta);
    const sentCompleted = sentOut.completedDeltaLink ?? (sentOut.deltaReset ? null : priorSentDelta);
    const inboxPending = inboxOut.pendingNextLink;
    const sentPending = sentOut.pendingNextLink;
    const hasPendingPages = Boolean(inboxPending || sentPending);
    const missingCheckpoint = inboxOut.missingCheckpoint || sentOut.missingCheckpoint;
    const deltaReset = inboxOut.deltaReset || sentOut.deltaReset;
    const resetFolders: Array<'inbox' | 'sentitems'> = [
      ...(inboxOut.deltaReset ? (['inbox'] as const) : []),
      ...(sentOut.deltaReset ? (['sentitems'] as const) : []),
    ];
    const resetErrors = [inboxOut.resetError, sentOut.resetError].filter((e): e is string => Boolean(e));
    const wasReconciling = cursor.m365ReconcilePending === true || cursor.reconciling === true;
    const stillReconciling =
      resetErrors.length > 0 ||
      ((deltaReset || wasReconciling) && (hasPendingPages || missingCheckpoint));

    const nextCursor: Record<string, unknown> = {
      ...cursor,
      lastSyncAttemptAt: nowIso,
    };

    if (inboxCompleted) {
      nextCursor.deltaLink = inboxCompleted;
      nextCursor.inboxDeltaLink = inboxCompleted;
    } else {
      delete nextCursor.deltaLink;
      delete nextCursor.inboxDeltaLink;
    }

    if (sentCompleted) {
      nextCursor.sentDeltaLink = sentCompleted;
    } else {
      delete nextCursor.sentDeltaLink;
    }

    if (hasPendingPages) {
      if (inboxPending) {
        nextCursor.inboxNextLink = inboxPending;
      } else {
        delete nextCursor.inboxNextLink;
      }
      if (sentPending) {
        nextCursor.sentNextLink = sentPending;
      } else {
        delete nextCursor.sentNextLink;
      }
      nextCursor.m365NextLink = inboxPending ?? sentPending;
      nextCursor.hasPendingPages = true;
    } else {
      delete nextCursor.inboxNextLink;
      delete nextCursor.sentNextLink;
      delete nextCursor.m365NextLink;
      delete nextCursor.hasPendingPages;
    }

    if (deltaReset) {
      nextCursor.lastDeltaResetAt = nowIso;
      nextCursor.m365DeltaResetCount = readNonNegativeInt(cursor.m365DeltaResetCount) + 1;
    }

    if (stillReconciling) {
      nextCursor.deltaReset = true;
      nextCursor.reconciling = true;
      nextCursor.m365ReconcilePending = true;
      if (resetFolders.length > 0) {
        nextCursor.m365DeltaResetFolders = resetFolders;
      }
      delete nextCursor.reconsentRequired;
      delete nextCursor.missingScopes;
      nextCursor.syncHealth = 'degraded';
      if (resetErrors.length > 0) {
        nextCursor.lastSyncError = `Microsoft 365 delta cursor reset; fresh reconciliation retry pending (${resetErrors.join('; ')})`;
      } else {
        const pendingFolders = [
          ...(inboxPending ? ['inbox'] : []),
          ...(sentPending ? ['sent'] : []),
        ];
        nextCursor.lastSyncError = `Microsoft 365 delta cursor reset; reconciliation in progress (${pendingFolders.join(', ') || 'resync'})`;
      }
    } else if (missingCheckpoint) {
      nextCursor.missingDeltaCheckpoint = true;
      nextCursor.syncHealth = 'degraded';
      nextCursor.lastSyncError = 'm365_missing_delta_checkpoint';
      delete nextCursor.reconciling;
      delete nextCursor.m365ReconcilePending;
      delete nextCursor.deltaReset;
      delete nextCursor.m365DeltaResetFolders;
    } else if (hasPendingPages) {
      const pendingFolders = [
        ...(inboxPending ? ['inbox'] : []),
        ...(sentPending ? ['sent'] : []),
      ];
      delete nextCursor.missingDeltaCheckpoint;
      delete nextCursor.reconsentRequired;
      delete nextCursor.missingScopes;
      delete nextCursor.reconciling;
      delete nextCursor.m365ReconcilePending;
      delete nextCursor.deltaReset;
      delete nextCursor.m365DeltaResetFolders;
      nextCursor.syncHealth = 'degraded';
      nextCursor.lastSyncError = `Microsoft 365 delta sync has unfinished continuation pages (${pendingFolders.join(', ')})`;
    } else {
      delete nextCursor.missingDeltaCheckpoint;
      delete nextCursor.lastSyncError;
      delete nextCursor.reconsentRequired;
      delete nextCursor.missingScopes;
      delete nextCursor.reconciling;
      delete nextCursor.m365ReconcilePending;
      delete nextCursor.deltaReset;
      delete nextCursor.m365DeltaResetFolders;
      nextCursor.syncHealth = 'healthy';
      nextCursor.lastSyncedAt = nowIso;
      nextCursor.lastHealthySyncAt = nowIso;
    }

    return {
      messages,
      nextCursor,
      removedCount: inboxOut.removedCount + sentOut.removedCount,
      optOutBodyDetectionAvailable: fullContent,
      ...(deltaReset ? { deltaReset: true, resetFolders } : {}),
      ...(stillReconciling ? { reconciling: true } : {}),
    };
  }

  async send(
    input: RepOutboundEmailInput,
    opts: { accessToken?: string; grantedScopes?: readonly string[] | string } = {},
  ): Promise<RepOutboundResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'M365 Graph send requires a runtime token resolved from connect_binding_ref');
    }
    if (opts.grantedScopes !== undefined) {
      assertGrantedMailboxScopes('microsoft', opts.grantedScopes, 'send');
    }
    if (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim()) {
      throw new MailPolicyError('MISSING_IDEMPOTENCY_KEY', 'M365 Graph send requires an idempotencyKey');
    }
    const idempotencyKey = assertSafeHeaderValue(input.idempotencyKey, 'Idempotency-Key').trim();
    const extraHeaders = sanitizeOutboundHeaders(input.headers).filter(
      ([name]) => name.toLowerCase() !== 'x-archway-idempotency-key',
    );
    const headersWithIdempotency: Array<[string, string]> = [
      ['X-Archway-Idempotency-Key', idempotencyKey],
      ...extraHeaders,
    ];
    const safeThreadId =
      input.threadId !== undefined ? assertSafeHeaderValue(input.threadId, 'Thread-Id').trim() || null : null;
    const hasNonXHeaders = extraHeaders.some(([name]) => !name.toLowerCase().startsWith('x-'));

    if (hasNonXHeaders || input.inReplyTo || (input.references && input.references.length > 0)) {
      const rfcMessageId = buildDeterministicM365RfcMessageId({
        fromEmail: input.fromEmail,
        idempotencyKey,
      });
      const { mime: mimeMessage } = buildRepOutboundMimeMessage(
        input,
        headersWithIdempotency,
        'm365',
        rfcMessageId,
      );
      const mimeBase64 = Buffer.from(mimeMessage, 'utf8').toString('base64');
      const res = await this.fetchImpl(`${this.baseUrl}/me/sendMail`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${opts.accessToken}`,
          'content-type': 'text/plain',
        },
        body: mimeBase64,
      });
      if (!res.ok) {
        const errBody = await res.text();
        if (res.status === 403) {
          throw new MailPolicyError(
            'MAILBOX_INSUFFICIENT_SCOPE',
            `Microsoft Graph sendMail rejected with HTTP 403. Reconnect and re-consent Microsoft 365 with Mail.ReadWrite and Mail.Send in Governance -> Mailboxes. (${errBody.slice(0, 200)})`,
          );
        }
        throw new Error(`Microsoft Graph send failed (${res.status}): ${errBody}`);
      }
      return {
        provider: 'm365',
        externalMessageId: rfcMessageId,
        threadId: safeThreadId,
        rfcMessageId,
      };
    }

    const subject = assertSafeHeaderValue(input.subject, 'Subject');
    const toEmail = assertSafeHeaderValue(input.toEmail, 'To').trim();
    const internetMessageHeaders = headersWithIdempotency.map(([name, value]) => ({ name, value }));

    // Use Graph's official Draft-then-Send flow so Exchange Online assigns the authoritative
    // internetMessageId and conversationId without writing the read-only internetMessageId field.
    const createRes = await this.fetchImpl(`${this.baseUrl}/me/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        subject,
        body: input.html
          ? { contentType: 'HTML', content: input.html }
          : { contentType: 'Text', content: input.text },
        toRecipients: [{ emailAddress: { address: toEmail } }],
        internetMessageHeaders,
      }),
    });
    if (!createRes.ok) {
      const errBody = await createRes.text();
      if (createRes.status === 403) {
        throw new MailPolicyError(
          'MAILBOX_INSUFFICIENT_SCOPE',
          `Microsoft Graph draft create rejected with HTTP 403 (delegated Mail.ReadWrite is required for Draft-then-Send). Reconnect and re-consent Microsoft 365 in Governance -> Mailboxes. (${errBody.slice(0, 200)})`,
        );
      }
      throw new Error(`Microsoft Graph draft create failed (${createRes.status}): ${errBody}`);
    }
    const draft = (await createRes.json()) as {
      id?: string;
      internetMessageId?: string;
      conversationId?: string;
    };
    const draftId = readNonEmptyString(draft?.id);
    if (!draftId) {
      throw new Error('Microsoft Graph draft create returned response without message id');
    }

    const sendRes = await this.fetchImpl(`${this.baseUrl}/me/messages/${encodeURIComponent(draftId)}/send`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
      },
    });
    if (!sendRes.ok) {
      const errBody = await sendRes.text();
      if (sendRes.status === 403) {
        throw new MailPolicyError(
          'MAILBOX_INSUFFICIENT_SCOPE',
          `Microsoft Graph draft send rejected with HTTP 403 (delegated Mail.Send is required). Reconnect and re-consent Microsoft 365 in Governance -> Mailboxes. (${errBody.slice(0, 200)})`,
        );
      }
      throw new Error(`Microsoft Graph send failed (${sendRes.status}): ${errBody}`);
    }

    const rawDraftInternetMessageId = readNonEmptyString(draft.internetMessageId);
    const draftRfcMessageId = rawDraftInternetMessageId
      ? normalizeRfcMessageId(rawDraftInternetMessageId) ?? rawDraftInternetMessageId
      : undefined;
    const draftThreadId = readNonEmptyString(draft.conversationId) ?? safeThreadId;
    return {
      provider: 'm365',
      externalMessageId: draftRfcMessageId ?? draftId,
      threadId: draftThreadId,
      ...(draftRfcMessageId ? { rfcMessageId: draftRfcMessageId } : {}),
    };
  }
}

/**
 * Adapter 3: Universal IMAP/SMTP bridge (Fastmail, Proton Bridge, Zoho Mail, self-hosted Dovecot/Postfix).
 */
export class ImapSmtpAdapter implements RepMailboxAdapter {
  readonly provider = 'imap_smtp' as const;

  constructor(
    private readonly driver: {
      fetchSinceUid: (lastUid: number) => Promise<{ lastUid: number; messages: SyncedEmailMessage[] }>;
      sendSmtp: (input: RepOutboundEmailInput) => Promise<{ messageId: string }>;
    },
  ) {}

  async sync(cursor: Record<string, unknown>): Promise<MailboxSyncResult> {
    const lastUid = typeof cursor.lastUid === 'number' ? cursor.lastUid : 0;
    const res = await this.driver.fetchSinceUid(lastUid);
    const nowIso = new Date().toISOString();
    const nextCursor: Record<string, unknown> = {
      ...cursor,
      lastUid: res.lastUid,
      lastSyncedAt: nowIso,
      lastSyncAttemptAt: nowIso,
      lastHealthySyncAt: nowIso,
      syncHealth: 'healthy',
    };
    delete nextCursor.lastSyncError;
    delete nextCursor.reconsentRequired;
    delete nextCursor.missingScopes;
    delete nextCursor.imapPendingUids;
    delete nextCursor.hasMore;
    delete nextCursor.hasPendingPages;
    return {
      messages: res.messages,
      nextCursor,
    };
  }

  async send(input: RepOutboundEmailInput): Promise<RepOutboundResult> {
    const out = await this.driver.sendSmtp(input);
    return { provider: 'imap_smtp', externalMessageId: out.messageId, threadId: null };
  }
}

/**
 * Adapter 4: Zero-OAuth Cloudflare Email Routing Signed BCC Capture.
 * Generates cryptographically signed per-org/per-mailbox BCC capture addresses:
 *   bcc+<orgId>.<mailboxId>.<hmac16>@<inboundDomain>
 */
export function buildSignedBccAddress(
  orgId: string,
  mailboxId: string,
  inboundDomain: string,
  signingSecret: string,
): string {
  const payload = `${orgId}.${mailboxId}`;
  const sig = createHmac('sha256', signingSecret).update(payload).digest('hex').slice(0, 16);
  return `bcc+${payload}.${sig}@${inboundDomain}`;
}

export function verifySignedBccAddress(
  address: string,
  signingSecret: string,
): { ok: true; orgId: string; mailboxId: string } | { ok: false } {
  const match = /^bcc\+([A-Za-z0-9_-]{1,128})\.([0-9a-f-]{36})\.([0-9a-f]{16})@/i.exec(address.trim());
  if (!match) return { ok: false };
  const [, orgId, mailboxId, providedHex] = match;
  if (!orgId || !mailboxId || !providedHex) return { ok: false };
  const expectedHex = createHmac('sha256', signingSecret)
    .update(`${orgId}.${mailboxId}`)
    .digest('hex')
    .slice(0, 16);
  const a = Buffer.from(providedHex.toLowerCase(), 'utf8');
  const b = Buffer.from(expectedHex, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
  return { ok: true, orgId, mailboxId };
}

export class CloudflareBccAdapter implements RepMailboxAdapter {
  readonly provider = 'bcc' as const;

  async sync(cursor: Record<string, unknown>): Promise<MailboxSyncResult> {
    // Push-driven via POST /v1/mail/inbound/bcc; pull sync is a clean no-op
    return { messages: [], nextCursor: { ...cursor, mode: 'push_bcc' } };
  }

  async send(): Promise<RepOutboundResult> {
    throw new MailPolicyError(
      'BCC_CAPTURE_ONLY',
      'Cloudflare BCC mailbox is capture-only; connect Gmail, M365, or IMAP/SMTP for Lane 1 outbound sends',
    );
  }
}
