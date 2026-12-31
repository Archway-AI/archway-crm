import { createHmac, timingSafeEqual } from 'node:crypto';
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
  sync(cursor: Record<string, unknown>, opts?: { accessToken?: string; maxMessages?: number }): Promise<MailboxSyncResult>;
  send(input: RepOutboundEmailInput, opts?: { accessToken?: string }): Promise<RepOutboundResult>;
}

const RAW_SECRET_REDACT = /\b(sk_live_[A-Za-z0-9]{16,}|re_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g;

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
    opts: { accessToken?: string; maxMessages?: number } = {},
  ): Promise<MailboxSyncResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Gmail sync requires a runtime token resolved from connect_binding_ref');
    }
    const max = opts.maxMessages ?? 50;
    const historyId = typeof cursor.historyId === 'string' ? cursor.historyId : null;
    const url = historyId
      ? `${this.baseUrl}/users/me/history?startHistoryId=${encodeURIComponent(historyId)}&maxResults=${max}`
      : `${this.baseUrl}/users/me/messages?maxResults=${max}`;

    const res = await this.fetchImpl(url, {
      headers: { authorization: `Bearer ${opts.accessToken}`, accept: 'application/json' },
    });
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
        internalDate?: string;
      }>;
    };

    const rawList =
      body.messages ??
      (body.history ?? [])
        .flatMap((h) => (h.messagesAdded ?? []).map((a) => a.message).filter((m): m is NonNullable<typeof m> => Boolean(m?.id)))
        .slice(0, max);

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
          bodyText: m.snippet ?? null,
          occurredAt: m.internalDate
            ? new Date(Number(m.internalDate)).toISOString()
            : new Date().toISOString(),
        });
        continue;
      }

      const detailUrl = `${this.baseUrl}/users/me/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`;
      const detailRes = await this.fetchImpl(detailUrl, {
        headers: { authorization: `Bearer ${opts.accessToken}`, accept: 'application/json' },
      }).catch(() => null);
      if (!detailRes || !detailRes.ok) continue;
      const detail = (await detailRes.json()) as {
        id: string;
        threadId?: string;
        labelIds?: string[];
        snippet?: string;
        internalDate?: string;
        payload?: { headers?: Array<{ name?: string; value?: string }> };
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
      messages.push({
        externalMessageId: detail.id,
        threadId: detail.threadId ?? m.threadId ?? null,
        direction: isSent ? 'outbound' : 'inbound',
        fromEmail: fromVal ? normalizeAddr(fromVal) : 'unknown@example.com',
        toEmails,
        subject: subjectVal || '(no subject)',
        bodyText: detail.snippet ?? null,
        occurredAt: detail.internalDate
          ? new Date(Number(detail.internalDate)).toISOString()
          : new Date().toISOString(),
      });
    }

    return {
      messages,
      nextCursor: {
        ...cursor,
        historyId: body.historyId ?? historyId ?? '1',
        lastSyncedAt: new Date().toISOString(),
      },
    };
  }

  async send(
    input: RepOutboundEmailInput,
    opts: { accessToken?: string } = {},
  ): Promise<RepOutboundResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Gmail send requires a runtime token resolved from connect_binding_ref');
    }
    const mimeLines = [
      `From: ${input.fromEmail}`,
      `To: ${input.toEmail}`,
      `Subject: ${input.subject}`,
      ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      input.text,
    ].join('\r\n');
    const raw = Buffer.from(mimeLines, 'utf8').toString('base64url');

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

  async sync(
    cursor: Record<string, unknown>,
    opts: { accessToken?: string; maxMessages?: number } = {},
  ): Promise<MailboxSyncResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'M365 Graph sync requires a runtime token resolved from connect_binding_ref');
    }
    const deltaLink = typeof cursor.deltaLink === 'string' ? cursor.deltaLink : null;
    const url = deltaLink ?? `${this.baseUrl}/me/mailFolders/inbox/messages/delta?$top=${opts.maxMessages ?? 50}`;
    const res = await this.fetchImpl(url, {
      headers: { authorization: `Bearer ${opts.accessToken}`, accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Microsoft Graph sync failed (${res.status}): ${await res.text()}`);
    const body = (await res.json()) as {
      '@odata.deltaLink'?: string;
      value?: Array<{
        id: string;
        conversationId?: string;
        subject?: string;
        bodyPreview?: string;
        receivedDateTime?: string;
        from?: { emailAddress?: { address?: string } };
        toRecipients?: Array<{ emailAddress?: { address?: string } }>;
      }>;
    };

    const messages: SyncedEmailMessage[] = (body.value ?? []).map((m) => ({
      externalMessageId: m.id,
      threadId: m.conversationId ?? null,
      direction: 'inbound',
      fromEmail: m.from?.emailAddress?.address ?? 'unknown@example.com',
      toEmails: (m.toRecipients ?? []).map((r) => r.emailAddress?.address ?? '').filter(Boolean),
      subject: m.subject ?? '(no subject)',
      bodyText: m.bodyPreview ?? null,
      occurredAt: m.receivedDateTime ?? new Date().toISOString(),
    }));

    return {
      messages,
      nextCursor: {
        ...cursor,
        deltaLink: body['@odata.deltaLink'] ?? deltaLink,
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
    const res = await this.fetchImpl(`${this.baseUrl}/me/sendMail`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          subject: input.subject,
          body: { contentType: 'Text', content: input.text },
          toRecipients: [{ emailAddress: { address: input.toEmail } }],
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
