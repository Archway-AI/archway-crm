import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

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
  orgId?: string;
  tags?: Record<string, string>;
}

export interface MailSendResult {
  provider: 'resend' | 'ses' | 'sandbox' | 'shadow_sink';
  messageId: string;
  replyTo: string | null;
}

export interface TransactionalMailTransport {
  readonly provider: 'resend' | 'ses' | 'sandbox' | 'shadow_sink';
  /**
   * True ONLY when the provider natively deduplicates retries using `idempotencyKey`
   * (e.g. Resend `Idempotency-Key` header, Sandbox, Shadow sink).
   * False for providers like AWS SES `SendEmail` or raw SMTP that do not deduplicate
   * retries server-side — ambiguous transport failures MUST NOT blind-retry.
   */
  readonly supportsProviderIdempotency?: boolean;
  send(msg: TransactionalMailMessage): Promise<MailSendResult>;
}

export const RESEND_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export function providerSupportsIdempotency(
  provider: string | null | undefined,
  explicitFlag?: boolean | null,
): boolean {
  if (typeof explicitFlag === 'boolean') {
    return explicitFlag;
  }
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  return normalized === 'resend' || normalized === 'sandbox' || normalized === 'shadow_sink';
}

export function transportSupportsProviderIdempotency(
  transport: Pick<TransactionalMailTransport, 'provider' | 'supportsProviderIdempotency'>,
): boolean {
  return providerSupportsIdempotency(transport.provider, transport.supportsProviderIdempotency);
}

export function computeProviderIdempotencyExpiresAt(
  provider: string | null | undefined,
  firstDispatchedAtIso: string,
  supportsProviderIdempotency: boolean,
): string | null {
  if (!supportsProviderIdempotency) return null;
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (normalized !== 'resend') return null;
  const firstMs = Date.parse(firstDispatchedAtIso);
  if (!Number.isFinite(firstMs)) return null;
  return new Date(firstMs + RESEND_IDEMPOTENCY_TTL_MS).toISOString();
}

export interface MailAttemptReceipt {
  provider: string;
  from_address?: string | null;
  operation_key?: string | null;
  request_digest?: string | null;
  first_dispatched_at?: string | null;
  idempotency_expires_at?: string | null;
  supports_provider_idempotency?: boolean;
  state?: 'dispatched_unresolved' | 'cleared_definite_pre_send_failure' | 'completed';
  completed_at?: string;
  started_at?: string;
  cleared_definite_pre_send_failure?: boolean;
  [key: string]: unknown;
}

export interface CurrentMailAttemptContext {
  provider: string;
  supportsProviderIdempotency: boolean;
  fromAddress?: string | null;
  operationKey?: string | null;
  requestDigest?: string | null;
}

export type PriorMailAttemptSafetyResult =
  | {
      allowRetry: true;
      reuseOriginalDispatchAt: string | null;
      priorIdempotencyExpiresAt: string | null;
    }
  | {
      allowRetry: false;
      reason:
        | 'prior_provider_non_idempotent'
        | 'current_provider_non_idempotent'
        | 'provider_changed'
        | 'from_address_changed'
        | 'operation_key_changed'
        | 'request_digest_changed'
        | 'idempotency_window_expired';
      priorProvider: string | null;
      message: string;
    };

export function computeMailAttemptRequestDigest(input: {
  to: readonly string[];
  from: string;
  replyTo?: string | null;
  subject: string;
  text: string;
  html?: string | null;
  category?: string | null;
  idempotencyKey?: string | null;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        to: input.to.map((addr) => addr.trim().toLowerCase()),
        from: input.from.trim().toLowerCase(),
        replyTo: input.replyTo ? input.replyTo.trim().toLowerCase() : null,
        subject: input.subject,
        text: input.text,
        html: input.html ?? null,
        category: input.category ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      }),
    )
    .digest('hex');
}

function normalizeNullableLower(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeNullableRaw(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Evaluates whether an existing mail attempt receipt allows automatic retry on the
 * currently configured transport. ALWAYS evaluates the prior attempt BEFORE trusting
 * the current transport so switching from a non-idempotent provider (e.g. SES) to an
 * idempotent one (e.g. Resend/Sandbox), changing sender identity, or retrying past a
 * provider's idempotency window (Resend 24h TTL) always fails closed.
 */
export function evaluatePriorMailAttemptRetrySafety(
  prior: MailAttemptReceipt | Record<string, unknown> | null | undefined,
  current: CurrentMailAttemptContext,
  nowMs: number = Date.now(),
): PriorMailAttemptSafetyResult {
  if (!prior || typeof prior !== 'object') {
    return { allowRetry: true, reuseOriginalDispatchAt: null, priorIdempotencyExpiresAt: null };
  }
  const rec = prior as MailAttemptReceipt;
  if (
    rec.cleared_definite_pre_send_failure === true ||
    rec.state === 'cleared_definite_pre_send_failure' ||
    rec.state === 'completed'
  ) {
    return { allowRetry: true, reuseOriginalDispatchAt: null, priorIdempotencyExpiresAt: null };
  }

  const priorProvider = normalizeNullableLower(rec.provider);
  const currentProvider = normalizeNullableLower(current.provider) ?? 'unknown';
  const priorSupportsIdem =
    typeof rec.supports_provider_idempotency === 'boolean'
      ? rec.supports_provider_idempotency
      : providerSupportsIdempotency(priorProvider);

  if (!priorSupportsIdem) {
    return {
      allowRetry: false,
      reason: 'prior_provider_non_idempotent',
      priorProvider,
      message: `prior non-idempotent mail dispatch via ${priorProvider ?? 'unknown'} exited before receipt was recorded (current provider: ${currentProvider}); reconcile provider logs before retrying`,
    };
  }

  if (!current.supportsProviderIdempotency) {
    return {
      allowRetry: false,
      reason: 'current_provider_non_idempotent',
      priorProvider,
      message: `cannot retry unresolved mail dispatch from ${priorProvider ?? 'unknown'} onto non-idempotent provider ${currentProvider}; reconcile provider logs before retrying`,
    };
  }

  if (!priorProvider || priorProvider !== currentProvider) {
    return {
      allowRetry: false,
      reason: 'provider_changed',
      priorProvider,
      message: `mail transport provider changed from ${priorProvider ?? 'unknown'} to ${currentProvider} while a prior dispatch was unresolved; reconcile provider logs before retrying`,
    };
  }

  const priorFrom = normalizeNullableLower(rec.from_address);
  const currentFrom = normalizeNullableLower(current.fromAddress);
  if (priorFrom && currentFrom && priorFrom !== currentFrom) {
    return {
      allowRetry: false,
      reason: 'from_address_changed',
      priorProvider,
      message: `mail sender address changed from ${priorFrom} to ${currentFrom} while a prior dispatch via ${priorProvider} was unresolved; reconcile provider logs before retrying`,
    };
  }

  const priorOpKey = normalizeNullableRaw(rec.operation_key);
  const currentOpKey = normalizeNullableRaw(current.operationKey);
  if (priorOpKey && currentOpKey && priorOpKey !== currentOpKey) {
    return {
      allowRetry: false,
      reason: 'operation_key_changed',
      priorProvider,
      message: `mail operation key changed while a prior dispatch via ${priorProvider} was unresolved; reconcile provider logs before retrying`,
    };
  }

  const priorDigest = normalizeNullableLower(rec.request_digest);
  const currentDigest = normalizeNullableLower(current.requestDigest);
  if (priorDigest && currentDigest && priorDigest !== currentDigest) {
    return {
      allowRetry: false,
      reason: 'request_digest_changed',
      priorProvider,
      message: `mail request payload changed while a prior dispatch via ${priorProvider} was unresolved; reconcile provider logs before retrying`,
    };
  }

  const firstDispatchedAt =
    normalizeNullableRaw(rec.first_dispatched_at) ??
    normalizeNullableRaw(rec.started_at) ??
    normalizeNullableRaw(rec.completed_at);

  let expiresAt: string | null;
  if (typeof rec.idempotency_expires_at === 'string' && rec.idempotency_expires_at.trim()) {
    expiresAt = rec.idempotency_expires_at.trim();
  } else if (rec.idempotency_expires_at === null) {
    // Explicit null on Resend still falls back to 24h from first_dispatched_at if available
    expiresAt =
      priorProvider === 'resend' && firstDispatchedAt
        ? computeProviderIdempotencyExpiresAt(priorProvider, firstDispatchedAt, true)
        : null;
  } else {
    expiresAt =
      priorProvider === 'resend' && firstDispatchedAt
        ? computeProviderIdempotencyExpiresAt(priorProvider, firstDispatchedAt, true)
        : null;
  }

  if (priorProvider === 'resend' && expiresAt === null) {
    return {
      allowRetry: false,
      reason: 'idempotency_window_expired',
      priorProvider,
      message: `prior Resend dispatch is missing first_dispatched_at / idempotency_expires_at metadata; failing closed so expired 24h idempotency keys cannot duplicate mail`,
    };
  }

  if (expiresAt !== null) {
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      return {
        allowRetry: false,
        reason: 'idempotency_window_expired',
        priorProvider,
        message: `provider idempotency window for ${priorProvider} expired at ${expiresAt}; reconcile provider logs before retrying`,
      };
    }
  }

  return {
    allowRetry: true,
    reuseOriginalDispatchAt: firstDispatchedAt,
    priorIdempotencyExpiresAt: expiresAt,
  };
}

export class MailPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'MailPolicyError';
    this.code = code;
  }
}

export class MailTransportError extends Error {
  readonly provider: string;
  readonly statusCode: number | null;
  /**
   * True ONLY when the provider deterministically rejected the request before
   * queuing or transmitting mail (e.g. HTTP 400/401/403/404/422/429).
   * False for HTTP 408/5xx, network errors, timeouts, and dropped responses where
   * delivery outcome is uncertain.
   */
  readonly definitePreSendFailure: boolean;

  constructor(
    provider: string,
    statusCode: number | null,
    definitePreSendFailure: boolean,
    message: string,
  ) {
    super(message);
    this.name = 'MailTransportError';
    this.provider = provider;
    this.statusCode = statusCode;
    this.definitePreSendFailure = definitePreSendFailure;
  }
}

export function isDefinitePreSendHttpStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408;
}

export function classifyMailSendError(err: unknown): {
  definitePreSendFailure: boolean;
  statusCode: number | null;
  reason: string;
} {
  if (err instanceof MailPolicyError) {
    return { definitePreSendFailure: true, statusCode: 422, reason: err.message };
  }
  if (err instanceof MailTransportError) {
    return {
      definitePreSendFailure: err.definitePreSendFailure,
      statusCode: err.statusCode,
      reason: err.message,
    };
  }
  if (err && typeof err === 'object') {
    const rec = err as { statusCode?: unknown; status?: unknown; definitePreSendFailure?: unknown; message?: unknown };
    if (typeof rec.definitePreSendFailure === 'boolean') {
      return {
        definitePreSendFailure: rec.definitePreSendFailure,
        statusCode: typeof rec.statusCode === 'number' ? rec.statusCode : typeof rec.status === 'number' ? rec.status : null,
        reason: typeof rec.message === 'string' ? rec.message : String(err),
      };
    }
    const numericStatus =
      typeof rec.statusCode === 'number'
        ? rec.statusCode
        : typeof rec.status === 'number'
          ? rec.status
          : null;
    if (numericStatus !== null) {
      return {
        definitePreSendFailure: isDefinitePreSendHttpStatus(numericStatus),
        statusCode: numericStatus,
        reason: typeof rec.message === 'string' ? rec.message : String(err),
      };
    }
  }
  const message = err instanceof Error ? err.message : String(err);
  const httpMatch = /\b(?:api error|http|status)\s+(\d{3})\b/i.exec(message);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    return {
      definitePreSendFailure: isDefinitePreSendHttpStatus(code),
      statusCode: code,
      reason: message,
    };
  }
  return {
    definitePreSendFailure: false,
    statusCode: null,
    reason: message,
  };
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

const B32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const REPLY_KIND_TO_CODE: Record<string, string> = {
  deal: 'd',
  quote: 'q',
  company: 'c',
  person: 'p',
  proposal: 'r',
};
const REPLY_CODE_TO_KIND: Record<string, string> = {
  d: 'deal',
  q: 'quote',
  c: 'company',
  p: 'person',
  r: 'proposal',
};

function encodeBase32Lower(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += B32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function decodeBase32Lower(input: string, expectedBytes: number): Uint8Array | null {
  const lower = input.toLowerCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of lower) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;
  if (out.length !== expectedBytes) return null;
  return new Uint8Array(out);
}

function uuidToBase32(uuid: string): string {
  const hex = uuid.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new MailPolicyError('INVALID_UUID', `Expected canonical UUID, received '${uuid}'`);
  }
  return encodeBase32Lower(Buffer.from(hex, 'hex'));
}

function base32ToUuid(b32: string): string | null {
  const bytes = decodeBase32Lower(b32, 16);
  if (!bytes) return null;
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ARCHWAY_HOSTED_REPLY_TO_DOMAIN = 'inbound.crm.archwayai.com';

const PLACEHOLDER_REPLY_DOMAIN_EXACT = new Set([
  'example.com',
  'example.org',
  'example.net',
  'invalid',
  'localhost',
  'local',
]);

const PLACEHOLDER_REPLY_DOMAIN_SUFFIXES = [
  '.example.com',
  '.example.org',
  '.example.net',
  '.invalid',
  '.localhost',
  '.local',
];

const DNS_REPLY_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function isConfiguredReplyToDomain(
  domain: string | null | undefined,
  opts?: { allowArchwayHostedDefault?: boolean },
): boolean {
  if (typeof domain !== 'string') return false;
  const normalized = domain.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized || normalized.length > 253) return false;
  if (!DNS_REPLY_DOMAIN_RE.test(normalized)) return false;
  if (PLACEHOLDER_REPLY_DOMAIN_EXACT.has(normalized)) return false;
  if (PLACEHOLDER_REPLY_DOMAIN_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    return false;
  }
  if (normalized === ARCHWAY_HOSTED_REPLY_TO_DOMAIN && opts?.allowArchwayHostedDefault !== true) {
    return false;
  }
  return true;
}

export function resolveOutboundRecordReplyTo(opts: {
  orgId: string;
  targetKind: string;
  recordId: string;
  replyToDomain?: string | null;
  replySigningSecret?: string | null;
  fallbackReplyTo?: string | null;
  allowArchwayHostedDefault?: boolean;
}): string | undefined {
  const secret = opts.replySigningSecret?.trim() ?? '';
  const domain = opts.replyToDomain?.trim() ?? '';
  if (
    secret.length > 0 &&
    isConfiguredReplyToDomain(domain, { allowArchwayHostedDefault: opts.allowArchwayHostedDefault })
  ) {
    return buildSignedRecordReplyTo(
      opts.orgId,
      opts.targetKind,
      opts.recordId,
      domain.toLowerCase().replace(/\.+$/, ''),
      secret,
    );
  }
  const fallback = opts.fallbackReplyTo?.trim();
  return fallback ? fallback : undefined;
}

export function buildSignedRecordReplyTo(
  orgId: string,
  targetKind: string,
  recordId: string,
  replyDomain: string,
  signingSecret: string,
): string {
  const normalizedKind = targetKind.trim().toLowerCase();
  const kindCode = REPLY_KIND_TO_CODE[normalizedKind] ?? normalizedKind;
  if (!/^[a-z][a-z0-9_]{0,24}$/.test(kindCode)) {
    throw new MailPolicyError('INVALID_REPLY_KIND', `Invalid reply target kind '${targetKind}'`);
  }
  const trimmedId = recordId.trim();
  let idToken: string;
  let canonicalId: string;
  if (UUID_RE.test(trimmedId)) {
    idToken = uuidToBase32(trimmedId);
    canonicalId = base32ToUuid(idToken)!;
  } else if (/^[A-Za-z0-9_-]{1,36}$/.test(trimmedId)) {
    idToken = trimmedId;
    canonicalId = trimmedId;
  } else {
    throw new MailPolicyError('INVALID_RECORD_ID', `Invalid reply target record ID '${recordId}'`);
  }
  const mac = createHmac('sha256', signingSecret)
    .update(`reply:${orgId}:${kindCode}:${canonicalId}`)
    .digest();
  const sigB32 = encodeBase32Lower(mac.subarray(0, 8));
  return `reply+${orgId}.${kindCode}.${idToken}.${sigB32}@${replyDomain}`;
}

export function verifySignedRecordReplyTo(
  address: string,
  signingSecret: string,
): { ok: true; orgId: string; targetKind: string; recordId: string } | { ok: false } {
  const match =
    /^reply\+([A-Za-z0-9_-]{1,64})\.([a-z][a-z0-9_]{0,24})\.([A-Za-z0-9_-]{1,36})\.([a-z2-7]{13})@/i.exec(
      address.trim(),
    );
  if (!match) return { ok: false };
  const [, orgId, rawKindCode, idToken, providedSig] = match;
  if (!orgId || !rawKindCode || !idToken || !providedSig) return { ok: false };
  const kindCode = rawKindCode.toLowerCase();
  const decodedUuid = /^[a-z2-7]{26}$/i.test(idToken) ? base32ToUuid(idToken) : null;
  const recordId = decodedUuid ?? idToken;
  const mac = createHmac('sha256', signingSecret)
    .update(`reply:${orgId}:${kindCode}:${recordId}`)
    .digest();
  const expectedSig = encodeBase32Lower(mac.subarray(0, 8));
  const a = Buffer.from(providedSig.toLowerCase(), 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
  return {
    ok: true,
    orgId,
    targetKind: REPLY_CODE_TO_KIND[kindCode] ?? kindCode,
    recordId,
  };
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
  const structured = verifySignedRecordReplyTo(address, signingSecret);
  if (structured.ok) {
    return {
      ok: true,
      threadToken: `${structured.orgId}.${structured.targetKind}.${structured.recordId}`,
    };
  }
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

export function resolveTransactionalMailTags(
  msg: Pick<TransactionalMailMessage, 'orgId' | 'tags'>,
): Array<{ name: string; value: string }> | undefined {
  const merged: Record<string, string> = {};
  if (msg.orgId?.trim()) {
    merged.org_id = msg.orgId.trim();
  }
  if (msg.tags) {
    for (const [rawName, rawValue] of Object.entries(msg.tags)) {
      const name = rawName.trim();
      const value = String(rawValue).trim();
      if (name && value) merged[name] = value;
    }
  }
  const entries = Object.entries(merged);
  return entries.length > 0 ? entries.map(([name, value]) => ({ name, value })) : undefined;
}

export class ResendMailTransport implements TransactionalMailTransport {
  readonly provider = 'resend' as const;
  readonly supportsProviderIdempotency = true as const;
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
        tags: resolveTransactionalMailTags(msg),
      }),
    });
    if (!res.ok) {
      throw new MailTransportError(
        'resend',
        res.status,
        isDefinitePreSendHttpStatus(res.status),
        `Resend API error ${res.status}: ${await res.text()}`,
      );
    }
    const body = (await res.json()) as { id: string };
    return { provider: 'resend', messageId: body.id, replyTo: msg.replyTo ?? null };
  }
}

export interface AwsSigV4Input {
  method: string;
  url: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  now?: Date;
  includeContentSha256Header?: boolean;
}

export interface AwsSigV4SignedRequest {
  amzDate: string;
  dateStamp: string;
  credentialScope: string;
  signedHeaders: string;
  payloadHash: string;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  authorization: string;
  headers: Record<string, string>;
}

function awsUriEncode(value: string, encodeSlash = true): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const ch = String.fromCharCode(byte);
    const isUnreserved =
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      ch === '-' ||
      ch === '_' ||
      ch === '.' ||
      ch === '~' ||
      (!encodeSlash && ch === '/');
    out += isUnreserved ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function canonicalizeAwsUri(pathname: string, service: string): string {
  if (!pathname || pathname === '/') return '/';
  // Per AWS SigV4 specification, Amazon S3 single-encodes URI path segments,
  // whereas all other AWS services (SES v2, IAM, SQS, etc.) double-encode them.
  const doubleEncode = service.trim().toLowerCase() !== 's3';
  return pathname
    .split('/')
    .map((segment) => {
      const encodedOnce = awsUriEncode(safeDecodeUriComponent(segment), true);
      return doubleEncode ? awsUriEncode(encodedOnce, true) : encodedOnce;
    })
    .join('/');
}

function canonicalizeAwsQuery(rawSearch: string): string {
  const query = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!query) return '';
  const pairs: Array<[string, string]> = [];
  for (const part of query.split('&')) {
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
    pairs.push([
      awsUriEncode(safeDecodeUriComponent(rawKey), true),
      awsUriEncode(safeDecodeUriComponent(rawVal), true),
    ]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function hmacSha256Raw(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export function signAwsSigV4(input: AwsSigV4Input): AwsSigV4SignedRequest {
  const parsed = new URL(input.url);
  const method = input.method.trim().toUpperCase();
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = createHash('sha256')
    .update(input.body ?? '')
    .digest('hex');

  const headerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    const lower = k.trim().toLowerCase();
    if (!lower) continue;
    headerMap.set(lower, v.trim().replace(/[ \t]+/g, ' '));
  }
  if (!headerMap.has('host')) {
    headerMap.set('host', parsed.host);
  }
  headerMap.set('x-amz-date', amzDate);
  if (input.includeContentSha256Header !== false) {
    headerMap.set('x-amz-content-sha256', payloadHash);
  }
  if (input.sessionToken) {
    headerMap.set('x-amz-security-token', input.sessionToken.trim());
  }

  const sortedHeaderKeys = [...headerMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap.get(k)}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');
  const canonicalUri = canonicalizeAwsUri(parsed.pathname, input.service);
  const canonicalQuery = canonicalizeAwsQuery(parsed.search);

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const canonicalRequestHash = createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, canonicalRequestHash].join('\n');

  const kDate = hmacSha256Raw(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256Raw(kDate, input.region);
  const kService = hmacSha256Raw(kRegion, input.service);
  const kSigning = hmacSha256Raw(kService, 'aws4_request');
  const signature = hmacSha256Raw(kSigning, stringToSign).toString('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const headers: Record<string, string> = {};
  for (const k of sortedHeaderKeys) {
    headers[k] = headerMap.get(k)!;
  }
  headers.authorization = authorization;

  return {
    amzDate,
    dateStamp,
    credentialScope,
    signedHeaders,
    payloadHash,
    canonicalRequest,
    stringToSign,
    signature,
    authorization,
    headers,
  };
}

export class AmazonSesMailTransport implements TransactionalMailTransport {
  readonly provider = 'ses' as const;
  /** AWS SES v2 SendEmail does NOT deduplicate custom headers; ambiguous failures require reconciliation. */
  readonly supportsProviderIdempotency = false as const;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(
    private readonly config: {
      region: string;
      endpointUrl?: string;
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
    },
    opts: { fetch?: typeof fetch; now?: () => Date } = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  async send(msg: TransactionalMailMessage): Promise<MailSendResult> {
    assertTransactionalPolicy(msg);
    const endpoint =
      this.config.endpointUrl ??
      `https://email.${this.config.region}.amazonaws.com/v2/email/outbound-emails`;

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

    const signed = signAwsSigV4({
      method: 'POST',
      url: endpoint,
      region: this.config.region,
      service: 'ses',
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      sessionToken: this.config.sessionToken,
      headers: {
        'content-type': 'application/json',
        'x-archway-idempotency-key': msg.idempotencyKey,
      },
      body: bodyStr,
      now: this.now(),
    });

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: signed.headers,
      body: bodyStr,
    });
    if (!res.ok) {
      throw new MailTransportError(
        'ses',
        res.status,
        isDefinitePreSendHttpStatus(res.status),
        `Amazon SES API error ${res.status}: ${await res.text()}`,
      );
    }
    const body = (await res.json()) as { MessageId: string };
    return { provider: 'ses', messageId: body.MessageId, replyTo: msg.replyTo ?? null };
  }
}

export const DEFAULT_SANDBOX_MAX_SENT = 500;

export class SandboxMailTransport implements TransactionalMailTransport {
  readonly provider = 'sandbox' as const;
  readonly supportsProviderIdempotency = true as const;
  readonly sent: Array<TransactionalMailMessage & { messageId: string }> = [];
  private readonly maxSent: number;
  private sequence = 0;

  constructor(opts: { maxSent?: number } = {}) {
    this.maxSent = Math.max(1, Math.trunc(opts.maxSent ?? DEFAULT_SANDBOX_MAX_SENT));
  }

  async send(msg: TransactionalMailMessage): Promise<MailSendResult> {
    assertTransactionalPolicy(msg);
    const existing = this.sent.find((m) => m.idempotencyKey === msg.idempotencyKey);
    if (existing) {
      return { provider: 'sandbox', messageId: existing.messageId, replyTo: existing.replyTo ?? null };
    }
    this.sequence += 1;
    const messageId = `sbx_${this.sequence}_${msg.idempotencyKey.slice(0, 12)}`;
    this.sent.push({ ...msg, messageId });
    if (this.sent.length > this.maxSent) {
      this.sent.splice(0, this.sent.length - this.maxSent);
    }
    return { provider: 'sandbox', messageId, replyTo: msg.replyTo ?? null };
  }
}

export * from './reply-content.js';
export * from './lane1.js';
export * from './backfill.js';
export * from './oauth.js';
export * from './calendar.js';
export * from './imap-caldav.js';
export * from './shadow.js';
export * from './quote-email.js';
