import { createHmac, timingSafeEqual } from 'node:crypto';

export type MailCategory =
  | 'quote_proposal'
  | 'deal_room_invite'
  | 'booking_confirmation'
  | 'form_auto_reply'
  | 'team_alias_reply'
  | 'internal_alert'
  | 'cold_outbound';

export interface TransactionalMailMessage {
  to: string[];
  from: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  category: MailCategory;
  idempotencyKey: string;
  tags?: Record<string, string>;
}

export interface MailSendResult {
  provider: 'resend' | 'ses' | 'sandbox';
  messageId: string;
  replyTo: string | null;
}

export interface TransactionalMailTransport {
  readonly provider: 'resend' | 'ses' | 'sandbox';
  send(msg: TransactionalMailMessage): Promise<MailSendResult>;
}

export class MailPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'MailPolicyError';
    this.code = code;
  }
}

/**
 * Hard Lane 2 policy guardrail: Resend ToS forbids cold outbound sales blasts,
 * and SES suspends accounts on high complaint/bounce rates.
 */
export function assertTransactionalPolicy(msg: TransactionalMailMessage): void {
  if (msg.category === 'cold_outbound') {
    throw new MailPolicyError(
      'COLD_OUTBOUND_FORBIDDEN_ON_LANE2',
      'Cold outbound sequences must send through a connected work mailbox (Lane 1: Gmail/M365/SMTP) or Archway Campaigns (Lane 3), never Resend/SES.',
    );
  }
  if (!msg.to.length || msg.to.length > 20) {
    throw new MailPolicyError(
      'INVALID_RECIPIENT_COUNT',
      'Transactional CRM emails must have between 1 and 20 recipients (delegate bulk sends to Archway Campaigns).',
    );
  }
  if (!msg.idempotencyKey.trim()) {
    throw new MailPolicyError('MISSING_IDEMPOTENCY_KEY', 'Transactional email requires an idempotencyKey');
  }
}

export function buildSignedReplyTo(
  threadToken: string,
  replyDomain: string,
  signingSecret: string,
): string {
  const sig = createHmac('sha256', signingSecret).update(threadToken).digest('hex').slice(0, 16);
  return `reply+${threadToken}.${sig}@${replyDomain}`;
}

export function verifySignedReplyTo(
  address: string,
  signingSecret: string,
): { ok: true; threadToken: string } | { ok: false } {
  const match = /^reply\+([A-Za-z0-9_-]{4,64})\.([0-9a-f]{16})@/i.exec(address.trim());
  if (!match) return { ok: false };
  const [, token, providedHex] = match;
  if (!token || !providedHex) return { ok: false };
  const expectedHex = createHmac('sha256', signingSecret).update(token).digest('hex').slice(0, 16);
  const a = Buffer.from(providedHex.toLowerCase(), 'utf8');
  const b = Buffer.from(expectedHex, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
  return { ok: true, threadToken: token };
}

/** Verify Resend / Svix webhook signature (v1,<base64>) */
export function verifyResendSvixSignature(
  rawBody: string,
  headers: { id: string; timestamp: string; signature: string },
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false;
  const rawKey = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  const signedPayload = `${headers.id}.${headers.timestamp}.${rawBody}`;
  const expected = createHmac('sha256', rawKey).update(signedPayload).digest('base64');
  const candidates = headers.signature.split(/\s+/);
  for (const cand of candidates) {
    const [ver, b64] = cand.split(',');
    if (ver !== 'v1' || !b64) continue;
    const a = Buffer.from(b64, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length === b.length && timingSafeEqual(a, b)) return true;
  }
  return false;
}

export class ResendMailTransport implements TransactionalMailTransport {
  readonly provider = 'resend' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly apiKey: string,
    opts: { baseUrl?: string; fetch?: typeof fetch } = {},
  ) {
    this.baseUrl = opts.baseUrl ?? 'https://api.resend.com';
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async send(msg: TransactionalMailMessage): Promise<MailSendResult> {
    assertTransactionalPolicy(msg);
    const res = await this.fetchImpl(`${this.baseUrl}/emails`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
        'idempotency-key': msg.idempotencyKey,
      },
      body: JSON.stringify({
        from: msg.from,
        to: msg.to,
        reply_to: msg.replyTo,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
        tags: msg.tags
          ? Object.entries(msg.tags).map(([name, value]) => ({ name, value }))
          : undefined,
      }),
    });
    if (!res.ok) {
      throw new Error(`Resend API error ${res.status}: ${await res.text()}`);
    }
    const body = (await res.json()) as { id: string };
    return { provider: 'resend', messageId: body.id, replyTo: msg.replyTo ?? null };
  }
}

export class AmazonSesMailTransport implements TransactionalMailTransport {
  readonly provider = 'ses' as const;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: {
      region: string;
      endpointUrl?: string;
      accessKeyId: string;
      secretAccessKey: string;
    },
    opts: { fetch?: typeof fetch } = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async send(msg: TransactionalMailMessage): Promise<MailSendResult> {
    assertTransactionalPolicy(msg);
    const endpoint =
      this.config.endpointUrl ??
      `https://email.${this.config.region}.amazonaws.com/v2/email/outbound-emails`;

    // Minimal SigV4-ready envelope (for local/proxy testing and BYO-AWS relay)
    const bodyStr = JSON.stringify({
      FromEmailAddress: msg.from,
      Destination: { ToAddresses: msg.to },
      ReplyToAddresses: msg.replyTo ? [msg.replyTo] : undefined,
      Content: {
        Simple: {
          Subject: { Data: msg.subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: msg.text, Charset: 'UTF-8' },
            ...(msg.html ? { Html: { Data: msg.html, Charset: 'UTF-8' } } : {}),
          },
        },
      },
    });

    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = createHmac('sha256', this.config.secretAccessKey)
      .update(`${dateStamp}:${this.config.region}:ses:${bodyStr}`)
      .digest('hex');

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-amz-date': amzDate,
        'x-archway-idempotency-key': msg.idempotencyKey,
        authorization: `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${dateStamp}/${this.config.region}/ses/aws4_request, Signature=${payloadHash}`,
      },
      body: bodyStr,
    });
    if (!res.ok) {
      throw new Error(`Amazon SES API error ${res.status}: ${await res.text()}`);
    }
    const body = (await res.json()) as { MessageId: string };
    return { provider: 'ses', messageId: body.MessageId, replyTo: msg.replyTo ?? null };
  }
}

export class SandboxMailTransport implements TransactionalMailTransport {
  readonly provider = 'sandbox' as const;
  readonly sent: Array<TransactionalMailMessage & { messageId: string }> = [];

  async send(msg: TransactionalMailMessage): Promise<MailSendResult> {
    assertTransactionalPolicy(msg);
    const existing = this.sent.find((m) => m.idempotencyKey === msg.idempotencyKey);
    if (existing) {
      return { provider: 'sandbox', messageId: existing.messageId, replyTo: existing.replyTo ?? null };
    }
    const messageId = `sbx_${this.sent.length + 1}_${msg.idempotencyKey.slice(0, 12)}`;
    this.sent.push({ ...msg, messageId });
    return { provider: 'sandbox', messageId, replyTo: msg.replyTo ?? null };
  }
}

export * from './lane1.js';
export * from './oauth.js';
export * from './calendar.js';
