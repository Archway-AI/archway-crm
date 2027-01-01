import { decodeRfc2047Header, parseRawMimeMessage } from './mime.ts';

export { decodeRfc2047Header, parseRawMimeMessage } from './mime.ts';

export interface Env {
  CRM_API_URL: string;
  BCC_FORWARD_BEARER_TOKEN?: string;
  CRM_BCC_FORWARD_SECRET?: string;
}

export interface EmailMessageLike {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  setReject?(reason: string): void;
}

export interface ParsedBccPayload {
  bcc_address: string;
  external_message_id: string;
  from_email: string;
  to_emails: string[];
  subject: string;
  body_text: string;
  occurred_at: string;
}

export interface ParsedReplyPayload {
  reply_address: string;
  external_message_id: string;
  from_email: string;
  to_emails: string[];
  subject: string;
  body_text: string;
  occurred_at: string;
}

const PERMANENT_REJECT_STATUSES = new Set([400, 401, 403, 422]);

export function extractEmailAddresses(headerValue: string | null): string[] {
  if (!headerValue) return [];
  const decoded = decodeRfc2047Header(headerValue);
  const matches = decoded.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
  return Array.from(new Set(matches.map((m) => m.toLowerCase())));
}

export function extractPlainTextFromRawMime(rawEmail: string | Uint8Array): string {
  return parseRawMimeMessage(rawEmail).text;
}

export function buildInboundBccPayload(input: {
  envelopeTo: string;
  envelopeFrom: string;
  headers: Headers;
  rawText: string;
  rawBytes?: Uint8Array;
}): ParsedBccPayload {
  const parsed = parseRawMimeMessage(input.rawBytes ?? input.rawText, { fallbackHeaders: input.headers });
  const toHeader = input.headers.get('to') ?? parsed.headers.get('to') ?? null;
  const ccHeader = input.headers.get('cc') ?? parsed.headers.get('cc') ?? null;
  const rawSubject = input.headers.get('subject') ?? parsed.headers.get('subject') ?? '';
  const subject = decodeRfc2047Header(rawSubject).trim() || '(No subject)';
  const rawMsgId = (input.headers.get('message-id') ?? parsed.headers.get('message-id') ?? '')
    .replace(/[<>]/g, '')
    .trim();
  const toList = [...extractEmailAddresses(toHeader), ...extractEmailAddresses(ccHeader)].filter(
    (addr) => addr !== input.envelopeTo.toLowerCase(),
  );
  const fromEmails = extractEmailAddresses(input.headers.get('from') ?? parsed.headers.get('from') ?? null);
  const fromEmail = fromEmails[0] ?? input.envelopeFrom.toLowerCase();

  return {
    bcc_address: input.envelopeTo.trim(),
    external_message_id: rawMsgId || `cf_bcc_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`,
    from_email: fromEmail,
    to_emails: toList.length > 0 ? toList : [fromEmail],
    subject,
    body_text: parsed.text,
    occurred_at: new Date().toISOString(),
  };
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>, maxBytes = 256_000): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxBytes - total;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(slice);
        total += slice.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

export function buildInboundReplyPayload(input: {
  envelopeTo: string;
  envelopeFrom: string;
  headers: Headers;
  rawText: string;
  rawBytes?: Uint8Array;
}): ParsedReplyPayload {
  const bcc = buildInboundBccPayload(input);
  return {
    reply_address: bcc.bcc_address,
    external_message_id: bcc.external_message_id,
    from_email: bcc.from_email,
    to_emails: bcc.to_emails,
    subject: bcc.subject,
    body_text: bcc.body_text,
    occurred_at: bcc.occurred_at,
  };
}

function permanentRejectReason(status: number, isReply: boolean): string {
  const routeLabel = isReply ? 'Reply-To' : 'BCC';
  if (status === 401) {
    return isReply ? 'Invalid signed Reply-To address signature' : 'Invalid signed BCC address signature';
  }
  if (status === 403) {
    return `Archway CRM rejected inbound ${routeLabel} message (forbidden)`;
  }
  if (status === 400 || status === 422) {
    return `Archway CRM rejected malformed inbound ${routeLabel} message (HTTP ${status})`;
  }
  return `Archway CRM rejected inbound ${routeLabel} message (HTTP ${status})`;
}

export async function handleEmailEvent(
  message: EmailMessageLike,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ forwarded: boolean; status: number; route?: 'bcc' | 'reply' }> {
  const localPart = (message.to.split('@')[0] ?? '').toLowerCase();
  const isBcc = localPart.startsWith('bcc+');
  const isReply = localPart.startsWith('reply+');
  if (!isBcc && !isReply) {
    message.setReject?.('Address is not a signed Archway CRM inbound route');
    return { forwarded: false, status: 400 };
  }

  const rawBytes = await readStreamBytes(message.raw);
  const rawText = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
  const apiUrl = env.CRM_API_URL.replace(/\/+$/, '');
  const endpoint = isReply ? '/v1/mail/inbound/reply' : '/v1/mail/inbound/bcc';
  const payload = isReply
    ? buildInboundReplyPayload({
        envelopeTo: message.to,
        envelopeFrom: message.from,
        headers: message.headers,
        rawText,
        rawBytes,
      })
    : buildInboundBccPayload({
        envelopeTo: message.to,
        envelopeFrom: message.from,
        headers: message.headers,
        rawText,
        rawBytes,
      });

  const forwardSecret = env.BCC_FORWARD_BEARER_TOKEN?.trim() || env.CRM_BCC_FORWARD_SECRET?.trim();
  const route: 'bcc' | 'reply' = isReply ? 'reply' : 'bcc';
  let resp: Response;
  try {
    resp = await fetchImpl(`${apiUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Archway-CRM-CF-Inbound-Router/2.7.0',
        ...(forwardSecret ? { authorization: `Bearer ${forwardSecret}` } : {}),
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Transient CRM inbound forwarding network error for ${route}: ${detail}`, { cause: err });
  }

  if (resp.ok) {
    return { forwarded: true, status: resp.status, route };
  }

  if (resp.status >= 500 || resp.status === 429 || resp.status === 408) {
    throw new Error(`Transient CRM inbound forwarding failure for ${route}: HTTP ${resp.status}`);
  }

  if (PERMANENT_REJECT_STATUSES.has(resp.status) || (resp.status >= 400 && resp.status < 500)) {
    message.setReject?.(permanentRejectReason(resp.status, isReply));
    return { forwarded: false, status: resp.status, route };
  }

  throw new Error(`Unexpected CRM inbound forwarding response for ${route}: HTTP ${resp.status}`);
}

export function handleFetchRequest(request: Request, env: Env): Response {
  const url = new URL(request.url);
  if (url.pathname === '/healthz' || url.pathname === '/') {
    return new Response(
      JSON.stringify({
        ok: true,
        service: 'archway-crm-bcc-router',
        version: '2.7.0',
        supported_routes: ['bcc+', 'reply+'],
        target: env.CRM_API_URL,
      }),
      { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
    );
  }
  return new Response(JSON.stringify({ ok: false, error: 'not_found' }), {
    status: 404,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export default {
  fetch(request: Request, env: Env): Response {
    return handleFetchRequest(request, env);
  },
  async email(message: EmailMessageLike, env: Env): Promise<void> {
    await handleEmailEvent(message, env);
  },
};
