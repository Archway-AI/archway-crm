import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MailPolicyError } from './index.js';

export type RepMailboxProvider = 'gmail' | 'm365' | 'imap_smtp' | 'bcc';
export type MailboxPrivacyTier = 'metadata_only' | 'subject_and_metadata' | 'full_content';

export interface SyncedEmailMessage {
  externalMessageId: string;
  threadId?: string | null;
  direction: 'inbound' | 'outbound';
  fromEmail: string;
  toEmails: string[];
  subject: string;
  bodyText?: string | null;
  occurredAt: string;
}

export interface RedactedEmailMessage {
  externalMessageId: string;
  threadId: string | null;
  direction: 'inbound' | 'outbound';
  fromEmail: string;
  toEmails: string[];
  summary: string;
  bodyText: string | null;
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
  inReplyTo?: string;
  idempotencyKey: string;
}

export interface RepOutboundResult {
  provider: RepMailboxProvider;
  externalMessageId: string;
  threadId: string | null;
}

export interface MailboxSyncResult {
  messages: SyncedEmailMessage[];
  nextCursor: Record<string, unknown>;
}

export interface RepMailboxAdapter {
  readonly provider: RepMailboxProvider;
  sync(
    cursor: Record<string, unknown>,
    opts?: { accessToken?: string; maxMessages?: number; privacyTier?: MailboxPrivacyTier },
  ): Promise<MailboxSyncResult>;
  send(input: RepOutboundEmailInput, opts?: { accessToken?: string }): Promise<RepOutboundResult>;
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

function assertSafeHeaderValue(value: string, field: string): string {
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

function buildRepOutboundMimeMessage(
  input: RepOutboundEmailInput,
  extraHeaders: Array<[string, string]>,
  boundaryPrefix: string,
): string {
  const fromEmail = assertSafeHeaderValue(input.fromEmail, 'From').trim();
  const toEmail = assertSafeHeaderValue(input.toEmail, 'To').trim();
  const subject = encodeRfc2047Subject(assertSafeHeaderValue(input.subject, 'Subject'));
  const inReplyTo = input.inReplyTo ? assertSafeHeaderValue(input.inReplyTo, 'In-Reply-To').trim() : undefined;

  const headerLines = [
    `From: ${fromEmail}`,
    `To: ${toEmail}`,
    `Subject: ${subject}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    'MIME-Version: 1.0',
    ...extraHeaders.map(([name, value]) => `${name}: ${value}`),
  ];

  if (input.html) {
    const boundary = `=_acrm_${boundaryPrefix}_${createHash('sha256')
      .update(`${input.idempotencyKey}:${randomBytes(8).toString('hex')}`)
      .digest('hex')
      .slice(0, 24)}`;
    return [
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
    ].join('\r\n');
  }

  return [
    ...headerLines,
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    input.text.replace(/\r?\n/g, '\r\n'),
  ].join('\r\n');
}

function stripHtmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface GmailMimePart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailMimePart[];
}

function decodeGmailBase64Url(data: string): string {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function extractGmailBodyText(payload?: GmailMimePart): string | null {
  if (!payload) return null;
  let plain: string | null = null;
  let html: string | null = null;
  const walk = (part: GmailMimePart) => {
    const mime = (part.mimeType ?? '').toLowerCase();
    if (part.body?.data) {
      if (mime === 'text/plain' && plain === null) {
        plain = decodeGmailBase64Url(part.body.data).trim();
      } else if (mime === 'text/html' && html === null) {
        html = decodeGmailBase64Url(part.body.data);
      }
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) {
        walk(child);
      }
    }
  };
  walk(payload);
  if (plain) return plain;
  if (html) {
    const stripped = stripHtmlToPlainText(html);
    if (stripped) return stripped;
  }
  return null;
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

  if (tier === 'metadata_only') {
    return {
      externalMessageId: msg.externalMessageId,
      threadId: msg.threadId ?? null,
      direction: msg.direction,
      fromEmail,
      toEmails,
      summary: `${directionLabel} [subject redacted · metadata_only]`,
      bodyText: null,
      visibilityLevel: 'metadata_only',
      occurredAt: msg.occurredAt,
    };
  }

  const content = mailboxReplyContent(msg, tier);
  const cleanSubject = content.subject || '(no subject)';
  if (tier === 'subject_and_metadata') {
    return {
      externalMessageId: msg.externalMessageId,
      threadId: msg.threadId ?? null,
      direction: msg.direction,
      fromEmail,
      toEmails,
      summary: `${directionLabel}: ${cleanSubject}`,
      bodyText: null,
      visibilityLevel: 'subject_and_metadata',
      occurredAt: msg.occurredAt,
    };
  }

  return {
    externalMessageId: msg.externalMessageId,
    threadId: msg.threadId ?? null,
    direction: msg.direction,
    fromEmail,
    toEmails,
    summary: `${directionLabel}: ${cleanSubject}`,
    bodyText: content.bodyText || null,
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

/**
 * Adapter 1: Google Workspace (Gmail REST API v1).
 * Credentials live exclusively in Archway Connect (`connect:` binding ref); short-lived access tokens are injected at runtime.
 */
export class GmailWorkspaceAdapter implements RepMailboxAdapter {
  readonly provider = 'gmail' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { baseUrl?: string; fetch?: typeof fetch } = {}) {
    this.baseUrl = (opts.baseUrl ?? 'https://gmail.googleapis.com/gmail/v1').replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async sync(
    cursor: Record<string, unknown>,
    opts: { accessToken?: string; maxMessages?: number; privacyTier?: MailboxPrivacyTier } = {},
  ): Promise<MailboxSyncResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Gmail sync requires a runtime token resolved from connect_binding_ref');
    }
    const max = opts.maxMessages ?? 50;
    const authHeaders = { authorization: `Bearer ${opts.accessToken}`, accept: 'application/json' };
    const historyId = typeof cursor.historyId === 'string' && cursor.historyId.trim() ? cursor.historyId.trim() : null;
    let usedHistory = Boolean(historyId);
    const listUrl = `${this.baseUrl}/users/me/messages?maxResults=${max}`;
    const initialUrl = historyId
      ? `${this.baseUrl}/users/me/history?startHistoryId=${encodeURIComponent(historyId)}&maxResults=${max}`
      : listUrl;

    let res = await this.fetchImpl(initialUrl, { headers: authHeaders });
    if (usedHistory && res.status === 404) {
      usedHistory = false;
      res = await this.fetchImpl(listUrl, { headers: authHeaders });
    }
    if (!res.ok) throw new Error(`Gmail API sync failed (${res.status}): ${await res.text()}`);
    const body = (await res.json()) as {
      historyId?: string;
      history?: Array<{
        messagesAdded?: Array<{ message?: { id: string; threadId?: string; labelIds?: string[] } }>;
      }>;
      messages?: Array<{
        id: string;
        threadId?: string;
        direction?: 'inbound' | 'outbound';
        from?: string;
        to?: string[];
        subject?: string;
        snippet?: string;
        bodyText?: string;
        internalDate?: string;
      }>;
    };

    let nextHistoryId: string | undefined =
      typeof body.historyId === 'string' && body.historyId.trim() ? body.historyId.trim() : undefined;
    if (!nextHistoryId && !usedHistory) {
      const profileRes = await this.fetchImpl(`${this.baseUrl}/users/me/profile`, { headers: authHeaders }).catch(
        () => null,
      );
      if (profileRes?.ok) {
        const profile = (await profileRes.json().catch(() => null)) as { historyId?: string | number } | null;
        if (profile?.historyId !== undefined && profile.historyId !== null && String(profile.historyId).trim()) {
          nextHistoryId = String(profile.historyId).trim();
        }
      }
    } else if (!nextHistoryId && usedHistory && historyId) {
      nextHistoryId = historyId;
    }

    const rawList =
      body.messages ??
      (body.history ?? [])
        .flatMap((h) => (h.messagesAdded ?? []).map((a) => a.message).filter((m): m is NonNullable<typeof m> => Boolean(m?.id)))
        .slice(0, max);

    const fetchFull = opts.privacyTier === 'full_content';
    const seenIds = new Set<string>();
    const messages: SyncedEmailMessage[] = [];
    for (const m of rawList) {
      if (!m.id || seenIds.has(m.id)) continue;
      seenIds.add(m.id);
      if ('from' in m && m.from) {
        messages.push({
          externalMessageId: m.id,
          threadId: m.threadId ?? null,
          direction: m.direction ?? 'inbound',
          fromEmail: m.from,
          toEmails: m.to ?? [],
          subject: m.subject ?? '(no subject)',
          bodyText: m.bodyText ?? m.snippet ?? null,
          occurredAt: m.internalDate
            ? new Date(Number(m.internalDate)).toISOString()
            : new Date().toISOString(),
        });
        continue;
      }

      const detailUrl = fetchFull
        ? `${this.baseUrl}/users/me/messages/${encodeURIComponent(m.id)}?format=full`
        : `${this.baseUrl}/users/me/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`;
      const detailRes = await this.fetchImpl(detailUrl, { headers: authHeaders }).catch(() => null);
      if (!detailRes || !detailRes.ok) continue;
      const detail = (await detailRes.json()) as {
        id: string;
        threadId?: string;
        labelIds?: string[];
        snippet?: string;
        internalDate?: string;
        payload?: GmailMimePart & { headers?: Array<{ name?: string; value?: string }> };
      };
      const hdr = (name: string) =>
        detail.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';
      const fromVal = hdr('From');
      const toVal = hdr('To');
      const subjectVal = hdr('Subject');
      const toEmails = toVal
        .split(',')
        .map((s) => normalizeAddr(s))
        .filter((s) => s.includes('@'));
      const isSent = Array.isArray(detail.labelIds) && detail.labelIds.includes('SENT');
      const bodyText = fetchFull
        ? extractGmailBodyText(detail.payload) ?? detail.snippet ?? null
        : detail.snippet ?? null;
      messages.push({
        externalMessageId: detail.id,
        threadId: detail.threadId ?? m.threadId ?? null,
        direction: isSent ? 'outbound' : 'inbound',
        fromEmail: fromVal ? normalizeAddr(fromVal) : 'unknown@example.com',
        toEmails,
        subject: subjectVal || '(no subject)',
        bodyText,
        occurredAt: detail.internalDate
          ? new Date(Number(detail.internalDate)).toISOString()
          : new Date().toISOString(),
      });
    }

    const nextCursor: Record<string, unknown> = {
      ...cursor,
      lastSyncedAt: new Date().toISOString(),
    };
    if (nextHistoryId) {
      nextCursor.historyId = nextHistoryId;
    } else {
      delete nextCursor.historyId;
    }

    return { messages, nextCursor };
  }

  async send(
    input: RepOutboundEmailInput,
    opts: { accessToken?: string } = {},
  ): Promise<RepOutboundResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Gmail send requires a runtime token resolved from connect_binding_ref');
    }
    const extraHeaders = sanitizeOutboundHeaders(input.headers);
    const mimeMessage = buildRepOutboundMimeMessage(input, extraHeaders, 'gm');
    const raw = Buffer.from(mimeMessage, 'utf8').toString('base64url');

    const res = await this.fetchImpl(`${this.baseUrl}/users/me/messages/send`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ raw }),
    });
    if (!res.ok) throw new Error(`Gmail API send failed (${res.status}): ${await res.text()}`);
    const out = (await res.json()) as { id: string; threadId?: string };
    return { provider: 'gmail', externalMessageId: out.id, threadId: out.threadId ?? null };
  }
}

const MAX_M365_DELTA_PAGES = 5;
const MAX_M365_PAGE_SIZE = 50;

function withRemainingTop(url: string, remaining: number): string {
  const pageSize = Math.max(1, Math.min(MAX_M365_PAGE_SIZE, remaining));
  return url.replace(/([?&]\$top=)\d+/i, (_match, prefix: string) => `${prefix}${pageSize}`);
}

/**
 * Adapter 2: Microsoft 365 / Outlook (Microsoft Graph v1.0).
 */
export class Microsoft365GraphAdapter implements RepMailboxAdapter {
  readonly provider = 'm365' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { baseUrl?: string; fetch?: typeof fetch } = {}) {
    this.baseUrl = (opts.baseUrl ?? 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private async syncFolderDelta(
    startUrl: string,
    direction: 'inbound' | 'outbound',
    opts: { accessToken: string; maxMessages: number; fullContent: boolean; allowNotFound?: boolean },
  ): Promise<{ messages: SyncedEmailMessage[]; deltaLink: string | null }> {
    const messages: SyncedEmailMessage[] = [];
    let nextUrl: string | null = startUrl;
    let resumableCursor: string | null = null;
    let pages = 0;

    while (nextUrl && pages < MAX_M365_DELTA_PAGES && messages.length < opts.maxMessages) {
      pages += 1;
      const remaining = opts.maxMessages - messages.length;
      const pageSize = Math.max(1, Math.min(MAX_M365_PAGE_SIZE, remaining));
      const requestUrl = withRemainingTop(nextUrl, pageSize);
      const res = await this.fetchImpl(requestUrl, {
        headers: {
          authorization: `Bearer ${opts.accessToken}`,
          accept: 'application/json',
          prefer: `odata.maxpagesize=${pageSize}`,
        },
      });
      if (!res.ok) {
        if (opts.allowNotFound && res.status === 404) {
          return { messages, deltaLink: resumableCursor };
        }
        throw new Error(`Microsoft Graph sync failed (${res.status}): ${await res.text()}`);
      }
      const body = (await res.json()) as {
        '@odata.deltaLink'?: string;
        '@odata.nextLink'?: string;
        value?: Array<{
          id: string;
          conversationId?: string;
          subject?: string;
          bodyPreview?: string;
          body?: { contentType?: string; content?: string };
          receivedDateTime?: string;
          sentDateTime?: string;
          from?: { emailAddress?: { address?: string } };
          toRecipients?: Array<{ emailAddress?: { address?: string } }>;
        }>;
      };

      const rawItems = body.value ?? [];
      const truncated = rawItems.length > remaining;
      const consumedItems = truncated ? rawItems.slice(0, remaining) : rawItems;

      for (const m of consumedItems) {
        let bodyText: string | null = m.bodyPreview ?? null;
        if (opts.fullContent && m.body?.content) {
          bodyText =
            m.body.contentType?.toLowerCase() === 'html'
              ? stripHtmlToPlainText(m.body.content) || m.bodyPreview || null
              : m.body.content;
        }
        messages.push({
          externalMessageId: m.id,
          threadId: m.conversationId ?? null,
          direction,
          fromEmail: m.from?.emailAddress?.address ?? 'unknown@example.com',
          toEmails: (m.toRecipients ?? []).map((r) => r.emailAddress?.address ?? '').filter(Boolean),
          subject: m.subject ?? '(no subject)',
          bodyText,
          occurredAt:
            (direction === 'outbound' ? m.sentDateTime ?? m.receivedDateTime : m.receivedDateTime ?? m.sentDateTime) ??
            new Date().toISOString(),
        });
      }

      if (truncated) {
        // Never advance the cursor past a page whose tail was discarded by maxMessages.
        nextUrl = null;
        break;
      }

      if (body['@odata.deltaLink']) {
        resumableCursor = body['@odata.deltaLink'];
        nextUrl = null;
      } else if (body['@odata.nextLink']) {
        resumableCursor = body['@odata.nextLink'];
        nextUrl = body['@odata.nextLink'];
      } else {
        nextUrl = null;
      }
    }

    return { messages, deltaLink: resumableCursor };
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
    const inboxDelta = typeof cursor.deltaLink === 'string' && cursor.deltaLink.trim() ? cursor.deltaLink.trim() : null;
    const sentDelta =
      typeof cursor.sentDeltaLink === 'string' && cursor.sentDeltaLink.trim() ? cursor.sentDeltaLink.trim() : null;

    const inboxUrl = inboxDelta ?? `${this.baseUrl}/me/mailFolders/inbox/messages/delta?$top=${initialPageSize}`;
    const sentUrl = sentDelta ?? `${this.baseUrl}/me/mailFolders/sentitems/messages/delta?$top=${initialPageSize}`;

    const inboxOut = await this.syncFolderDelta(inboxUrl, 'inbound', {
      accessToken: opts.accessToken,
      maxMessages,
      fullContent,
    });
    const sentOut = await this.syncFolderDelta(sentUrl, 'outbound', {
      accessToken: opts.accessToken,
      maxMessages,
      fullContent,
      allowNotFound: true,
    });

    const seen = new Set<string>();
    const messages: SyncedEmailMessage[] = [];
    for (const msg of [...inboxOut.messages, ...sentOut.messages]) {
      if (seen.has(msg.externalMessageId)) continue;
      seen.add(msg.externalMessageId);
      messages.push(msg);
    }

    return {
      messages,
      nextCursor: {
        ...cursor,
        deltaLink: inboxOut.deltaLink ?? inboxDelta,
        sentDeltaLink: sentOut.deltaLink ?? sentDelta,
        lastSyncedAt: new Date().toISOString(),
      },
    };
  }

  async send(
    input: RepOutboundEmailInput,
    opts: { accessToken?: string } = {},
  ): Promise<RepOutboundResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'M365 Graph send requires a runtime token resolved from connect_binding_ref');
    }
    const extraHeaders = sanitizeOutboundHeaders(input.headers);
    const hasNonXHeaders = extraHeaders.some(([name]) => !name.toLowerCase().startsWith('x-'));

    if (hasNonXHeaders || input.inReplyTo) {
      const mimeMessage = buildRepOutboundMimeMessage(input, extraHeaders, 'm365');
      const mimeBase64 = Buffer.from(mimeMessage, 'utf8').toString('base64');
      const res = await this.fetchImpl(`${this.baseUrl}/me/sendMail`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${opts.accessToken}`,
          'content-type': 'text/plain',
        },
        body: mimeBase64,
      });
      if (!res.ok) throw new Error(`Microsoft Graph send failed (${res.status}): ${await res.text()}`);
      return {
        provider: 'm365',
        externalMessageId: `m365_${input.idempotencyKey}`,
        threadId: null,
      };
    }

    const subject = assertSafeHeaderValue(input.subject, 'Subject');
    const internetMessageHeaders = extraHeaders.map(([name, value]) => ({ name, value }));

    const res = await this.fetchImpl(`${this.baseUrl}/me/sendMail`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          subject,
          body: input.html
            ? { contentType: 'HTML', content: input.html }
            : { contentType: 'Text', content: input.text },
          toRecipients: [{ emailAddress: { address: input.toEmail } }],
          ...(internetMessageHeaders.length > 0 ? { internetMessageHeaders } : {}),
        },
        saveToSentItems: true,
      }),
    });
    if (!res.ok) throw new Error(`Microsoft Graph send failed (${res.status}): ${await res.text()}`);
    return {
      provider: 'm365',
      externalMessageId: `m365_${input.idempotencyKey}`,
      threadId: null,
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
    return {
      messages: res.messages,
      nextCursor: { ...cursor, lastUid: res.lastUid, lastSyncedAt: new Date().toISOString() },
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
