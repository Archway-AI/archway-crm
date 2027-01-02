import { randomUUID } from 'node:crypto';
import {
  AmazonSesMailTransport,
  assertTransactionalPolicy,
  MailPolicyError,
  ResendMailTransport,
  resolveTransactionalMailTags,
  SandboxMailTransport,
  type MailSendResult,
  type TransactionalMailMessage,
  type TransactionalMailTransport,
} from './index.js';
import {
  assertSafeHeaderValue,
  sanitizeOutboundHeaders,
  type RepMailboxAdapter,
  type RepOutboundEmailInput,
  type RepOutboundResult,
} from './lane1.js';

export const CRM_SHADOW_DEFAULT_TIMEOUT_MS = 10_000;

export interface CrmShadowConfig {
  readonly enabled: boolean;
  readonly sinkUrl?: string | undefined;
}

export interface CrmShadowLogger {
  info(event: string, detail: Record<string, unknown>): void;
  warn(event: string, detail: Record<string, unknown>): void;
}

export interface ShadowSinkMailTransportOptions {
  /** Base URL of the shadow sink (`POST ${sinkUrl}/resend/emails`). When omitted, logs locally with zero retention. */
  readonly sinkUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly logger?: CrmShadowLogger | undefined;
}

export interface ShadowWebhookDispatchResult {
  readonly ok: boolean;
  readonly httpStatus: number | null;
  readonly receiptId: string;
  readonly error: string | null;
}

const VALID_MAIL_PROVIDERS = new Set(['resend', 'ses', 'sandbox', 'shadow_sink']);

const defaultLogger: CrmShadowLogger = {
  info(event, detail) {
    console.info(event, JSON.stringify(detail));
  },
  warn(event, detail) {
    console.warn(event, JSON.stringify(detail));
  },
};

function hasUnsafePathSegments(rawPath: string): boolean {
  if (!rawPath) return false;
  if (rawPath.includes('\\') || /\/\/+/.test(rawPath)) return true;
  if (/%2f|%5c|%00/i.test(rawPath)) return true;
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return true;
    try {
      const decoded = decodeURIComponent(seg);
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Parses `CRM_SHADOW_MODE` fail-closed.
 * Accepts `1`/`true` (enabled), `0`/`false`/unset (disabled), and throws on any other value.
 */
export function parseCrmShadowModeFlag(raw: string | undefined): boolean {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  if (trimmed === '' || trimmed === '0' || trimmed === 'false') return false;
  if (trimmed === '1' || trimmed === 'true') return true;
  throw new Error('CRM_SHADOW_MODE must be 1, true, 0, or false');
}

/**
 * Validates `CRM_SHADOW_SINK_URL`:
 * - Canonical `http:` or `https:` URL
 * - No credentials, query string, fragment, whitespace, control characters, backslashes, or unsafe path segments
 */
export function parseCrmShadowSinkUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || /[\s\p{Cc}\\]/u.test(trimmed)) return null;
  const schemeSep = trimmed.indexOf('://');
  if (schemeSep < 0) return null;
  const pathStart = trimmed.indexOf('/', schemeSep + 3);
  if (pathStart >= 0 && hasUnsafePathSegments(trimmed.slice(pathStart))) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (hasUnsafePathSegments(parsed.pathname)) return null;

  const host = parsed.hostname.toLowerCase();
  if (!host || host.endsWith('.')) return null;

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

export function sanitizeCrmShadowTopic(topic: string): string {
  const cleaned = topic
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  return cleaned || 'event';
}

export function sanitizeShadowTargetHeader(rawTarget: string | undefined): string | undefined {
  if (!rawTarget?.trim()) return undefined;
  try {
    const parsed = new URL(rawTarget.trim());
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * Reads `CRM_SHADOW_MODE` and optional `CRM_SHADOW_SINK_URL` fail-closed.
 * - Rejects invalid boolean values for `CRM_SHADOW_MODE`.
 * - Rejects malformed/unsafe `CRM_SHADOW_SINK_URL`.
 * - Rejects setting `CRM_SHADOW_SINK_URL` when neither `CRM_SHADOW_MODE` nor `CRM_MAIL_PROVIDER=shadow_sink` is set.
 */
export function readCrmShadowEnv(env: NodeJS.ProcessEnv = process.env): CrmShadowConfig {
  const rawFlag = env.CRM_SHADOW_MODE;
  const enabled = parseCrmShadowModeFlag(rawFlag);
  const rawSink = env.CRM_SHADOW_SINK_URL?.trim();
  const mailProvider = env.CRM_MAIL_PROVIDER?.trim().toLowerCase();

  if (!rawSink) {
    return { enabled };
  }

  const sinkUrl = parseCrmShadowSinkUrl(rawSink);
  if (!sinkUrl) {
    throw new Error(
      'CRM_SHADOW_SINK_URL must be a valid http(s) URL without credentials, query, fragment, or unsafe path segments',
    );
  }

  if (
    !enabled &&
    (rawFlag === undefined || rawFlag.trim() === '') &&
    mailProvider !== 'shadow_sink'
  ) {
    throw new Error(
      'CRM_SHADOW_SINK_URL requires CRM_SHADOW_MODE=1|true (or explicit 0|false / CRM_MAIL_PROVIDER=shadow_sink)',
    );
  }

  return enabled ? { enabled: true, sinkUrl } : { enabled: false };
}

/**
 * Production-safe transactional shadow mail transport.
 * Enforces `assertTransactionalPolicy`, retains ZERO messages in memory (no unbounded growth),
 * and routes outbound emails to `${sinkUrl}/resend/emails` (or logs a structured notice when no URL is set).
 */
export class ShadowSinkMailTransport implements TransactionalMailTransport {
  readonly provider = 'shadow_sink' as const;
  readonly supportsProviderIdempotency = true as const;
  private readonly sinkUrl: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: CrmShadowLogger;

  constructor(opts: ShadowSinkMailTransportOptions = {}) {
    if (opts.sinkUrl !== undefined && opts.sinkUrl.trim() !== '') {
      const validated = parseCrmShadowSinkUrl(opts.sinkUrl);
      if (!validated) {
        throw new Error(
          'CRM_SHADOW_SINK_URL must be a valid http(s) URL without credentials, query, fragment, or unsafe path segments',
        );
      }
      this.sinkUrl = validated;
    }
    this.timeoutMs = opts.timeoutMs ?? CRM_SHADOW_DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetch ?? fetch;
    this.logger = opts.logger ?? defaultLogger;
  }

  async send(msg: TransactionalMailMessage): Promise<MailSendResult> {
    assertTransactionalPolicy(msg);
    const fallbackId = `shdw_crm_mail_${randomUUID()}`;

    if (!this.sinkUrl) {
      this.logger.info('crm_shadow_mail_intercepted', {
        messageId: fallbackId,
        category: msg.category,
        recipientCount: msg.to.length,
        idempotencyKey: msg.idempotencyKey,
      });
      return { provider: 'shadow_sink', messageId: fallbackId, replyTo: msg.replyTo ?? null };
    }

    const res = await this.fetchImpl(`${this.sinkUrl}/resend/emails`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': msg.idempotencyKey,
        'x-archway-shadow-sink': '1',
        'x-archway-shadow-service': 'archway-crm',
        'x-archway-shadow-category': msg.category,
      },
      body: JSON.stringify({
        from: msg.from,
        to: msg.to,
        reply_to: msg.replyTo,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
        tags: resolveTransactionalMailTags(msg),
        category: msg.category,
        shadow: true,
        service: 'archway-crm',
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(`CRM shadow mail sink answered HTTP ${res.status}`);
    }

    let messageId = fallbackId;
    try {
      const parsed = JSON.parse(text) as { id?: unknown; receiptId?: unknown; messageId?: unknown };
      const candidate = [parsed.id, parsed.receiptId, parsed.messageId].find(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      );
      if (candidate) messageId = candidate.trim();
    } catch {
      // Non-JSON 2xx response from sink; retain generated shdw_crm_mail_ ID.
    }

    return { provider: 'shadow_sink', messageId, replyTo: msg.replyTo ?? null };
  }
}

/**
 * Resolves CRM's transactional mail transport + shadow config from environment variables.
 * - Allows `CRM_MAIL_PROVIDER=shadow_sink` in `NODE_ENV=production` (zero unbounded in-memory retention).
 * - When `CRM_SHADOW_MODE=1|true`, automatically overrides ANY mail provider (`resend`, `ses`, `sandbox`) to
 *   `ShadowSinkMailTransport` so live Resend/SES credentials can never fire external emails.
 */
export function resolveCrmMailTransportFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { fetch?: typeof fetch; logger?: CrmShadowLogger } = {},
): { readonly mail: TransactionalMailTransport; readonly shadow: CrmShadowConfig } {
  const shadow = readCrmShadowEnv(env);
  const rawProvider = env.CRM_MAIL_PROVIDER?.trim().toLowerCase() || 'sandbox';
  if (!VALID_MAIL_PROVIDERS.has(rawProvider)) {
    throw new Error(
      `Invalid CRM_MAIL_PROVIDER '${rawProvider}' (expected resend, ses, sandbox, or shadow_sink)`,
    );
  }

  const rawSink = env.CRM_SHADOW_SINK_URL?.trim();
  const validatedSink = rawSink ? parseCrmShadowSinkUrl(rawSink) ?? undefined : undefined;

  if (shadow.enabled) {
    return {
      shadow,
      mail: new ShadowSinkMailTransport({
        sinkUrl: shadow.sinkUrl,
        fetch: opts.fetch,
        logger: opts.logger,
      }),
    };
  }

  if (rawProvider === 'shadow_sink') {
    return {
      shadow,
      mail: new ShadowSinkMailTransport({
        sinkUrl: validatedSink,
        fetch: opts.fetch,
        logger: opts.logger,
      }),
    };
  }

  const isProduction = env.NODE_ENV === 'production';

  if (rawProvider === 'resend') {
    const apiKey = env.RESEND_API_KEY?.trim();
    if (apiKey) {
      return {
        shadow,
        mail: new ResendMailTransport(apiKey, { fetch: opts.fetch }),
      };
    }
    if (isProduction) {
      throw new Error("CRM_MAIL_PROVIDER='resend' requires RESEND_API_KEY in NODE_ENV=production");
    }
  }

  if (rawProvider === 'ses') {
    const accessKeyId = env.AWS_SES_ACCESS_KEY_ID?.trim();
    const secretAccessKey = env.AWS_SES_SECRET_ACCESS_KEY?.trim();
    if (accessKeyId && secretAccessKey) {
      return {
        shadow,
        mail: new AmazonSesMailTransport(
          {
            region: env.AWS_SES_REGION?.trim() || 'us-east-1',
            accessKeyId,
            secretAccessKey,
            sessionToken: env.AWS_SES_SESSION_TOKEN?.trim() || undefined,
          },
          { fetch: opts.fetch },
        ),
      };
    }
    if (isProduction) {
      throw new Error(
        "CRM_MAIL_PROVIDER='ses' requires AWS_SES_ACCESS_KEY_ID and AWS_SES_SECRET_ACCESS_KEY in NODE_ENV=production",
      );
    }
  }

  return { shadow, mail: new SandboxMailTransport() };
}

/**
 * Dispatches an intercepted CRM outbound webhook / external delivery to `${sinkUrl}/webhook/crm/<topic>`
 * (or logs a structured shadow notice when no sink URL is set) with zero live external HTTP calls
 * and zero forwarded secrets/auth tokens.
 */
export async function dispatchCrmShadowWebhook(
  shadow: CrmShadowConfig,
  topic: string,
  payload: Record<string, unknown>,
  opts: {
    readonly originalTarget?: string | undefined;
    readonly idempotencyKey?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly fetch?: typeof fetch | undefined;
    readonly logger?: CrmShadowLogger | undefined;
  } = {},
): Promise<ShadowWebhookDispatchResult> {
  const cleanTopic = sanitizeCrmShadowTopic(topic);
  const cleanTarget = sanitizeShadowTargetHeader(opts.originalTarget);
  const logger = opts.logger ?? defaultLogger;
  let receiptId = `shdw_crm_${randomUUID()}`;

  if (!shadow.sinkUrl) {
    logger.info('crm_shadow_webhook_intercepted', {
      receiptId,
      topic: cleanTopic,
      ...(cleanTarget ? { originalTarget: cleanTarget } : {}),
    });
    return { ok: true, httpStatus: 200, receiptId, error: null };
  }

  const cleanSink = parseCrmShadowSinkUrl(shadow.sinkUrl);
  if (!cleanSink) {
    throw new Error(
      'CRM_SHADOW_SINK_URL must be a valid http(s) URL without credentials, query, fragment, or unsafe path segments',
    );
  }

  const fetchImpl = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? CRM_SHADOW_DEFAULT_TIMEOUT_MS;
  const targetUrl = `${cleanSink}/webhook/crm/${encodeURIComponent(cleanTopic)}`;

  try {
    const resp = await fetchImpl(targetUrl, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-archway-shadow-sink': '1',
        'x-archway-shadow-service': 'archway-crm',
        'x-archway-shadow-topic': cleanTopic,
        ...(cleanTarget ? { 'x-archway-shadow-target': cleanTarget } : {}),
        ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        shadow: true,
        service: 'archway-crm',
        receiptId,
        topic: cleanTopic,
        ...(cleanTarget ? { originalTarget: cleanTarget } : {}),
        payload,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await resp.text().catch(() => '');
    if (resp.ok) {
      try {
        const parsed = JSON.parse(text) as { receiptId?: unknown; id?: unknown };
        const candidate = [parsed.receiptId, parsed.id].find(
          (v): v is string => typeof v === 'string' && v.trim().length > 0,
        );
        if (candidate) receiptId = candidate.trim();
      } catch {
        // Non-JSON 2xx response from sink.
      }
      return { ok: true, httpStatus: resp.status, receiptId, error: null };
    }

    return {
      ok: false,
      httpStatus: resp.status,
      receiptId,
      error: `CRM shadow webhook sink answered HTTP ${resp.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      receiptId,
      error: err instanceof Error ? err.message : 'CRM shadow webhook sink network error',
    };
  }
}

/**
 * Wraps a Lane 1 `RepMailboxAdapter` so inbound `sync()` continues executing live while outbound `send()`
 * NEVER touches live Gmail/M365/SMTP and routes to `${CRM_SHADOW_SINK_URL}/webhook/crm/<topic>` without OAuth tokens.
 */
export function wrapShadowRepMailboxAdapter(
  adapter: RepMailboxAdapter,
  shadow: CrmShadowConfig,
  opts: {
    readonly topic?: string | undefined;
    readonly fetch?: typeof fetch | undefined;
    readonly logger?: CrmShadowLogger | undefined;
  } = {},
): RepMailboxAdapter {
  if (!shadow.enabled) return adapter;
  const topic = opts.topic ?? 'mailbox_send';

  return {
    provider: adapter.provider,
    sync: (cursor, syncOpts) => adapter.sync(cursor, syncOpts),
    async send(input: RepOutboundEmailInput): Promise<RepOutboundResult> {
      if (adapter.provider === 'bcc') {
        throw new MailPolicyError(
          'BCC_CAPTURE_ONLY',
          'Cloudflare BCC mailbox is capture-only; connect Gmail, M365, or IMAP/SMTP for Lane 1 outbound sends',
        );
      }
      assertSafeHeaderValue(input.fromEmail, 'From');
      assertSafeHeaderValue(input.toEmail, 'To');
      assertSafeHeaderValue(input.subject, 'Subject');
      sanitizeOutboundHeaders(input.headers);
      const threadId =
        input.threadId !== undefined ? assertSafeHeaderValue(input.threadId, 'Thread-Id').trim() || null : null;
      const inReplyTo =
        input.inReplyTo !== undefined ? assertSafeHeaderValue(input.inReplyTo, 'In-Reply-To').trim() || null : null;
      const references = input.references?.length
        ? input.references.map((ref) => assertSafeHeaderValue(ref, 'References').trim()).filter(Boolean)
        : undefined;
      const res = await dispatchCrmShadowWebhook(
        shadow,
        topic,
        {
          provider: adapter.provider,
          fromEmail: input.fromEmail,
          toEmail: input.toEmail,
          subject: input.subject,
          text: input.text,
          ...(input.html ? { html: input.html } : {}),
          ...(input.headers ? { headers: input.headers } : {}),
          threadId,
          inReplyTo,
          ...(references?.length ? { references } : {}),
          idempotencyKey: input.idempotencyKey,
        },
        {
          idempotencyKey: input.idempotencyKey,
          fetch: opts.fetch,
          logger: opts.logger,
        },
      );
      if (!res.ok) {
        throw new Error(res.error ?? 'CRM shadow mailbox send failed');
      }
      return {
        provider: adapter.provider,
        externalMessageId: res.receiptId,
        threadId: threadId ?? inReplyTo ?? null,
      };
    },
  };
}
