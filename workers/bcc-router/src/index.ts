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

export function extractEmailAddresses(headerValue: string | null): string[] {
  if (!headerValue) return [];
  const matches = headerValue.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
  return Array.from(new Set(matches.map((m) => m.toLowerCase())));
}

export function extractPlainTextFromRawMime(rawEmail: string): string {
  const splitIdx = rawEmail.search(/\r?\n\r?\n/);
  if (splitIdx < 0) return rawEmail.trim().slice(0, 16_000);
  const body = rawEmail.slice(splitIdx).trim();

  const cleaned = body
    .replace(/^--[^\r\n]+$/gm, '')
    .replace(/^Content-(?:Type|Transfer-Encoding|Disposition):[^\r\n]*$/gim, '')
    .replace(/=\r?\n/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned.slice(0, 16_000);
}

export function buildInboundBccPayload(input: {
  envelopeTo: string;
  envelopeFrom: string;
  headers: Headers;
  rawText: string;
}): ParsedBccPayload {
  const toHeader = input.headers.get('to');
  const ccHeader = input.headers.get('cc');
  const subject = (input.headers.get('subject') ?? '(No subject)').trim();
  const rawMsgId = (input.headers.get('message-id') ?? '').replace(/[<>]/g, '').trim();
  const toList = [...extractEmailAddresses(toHeader), ...extractEmailAddresses(ccHeader)].filter(
    (addr) => addr !== input.envelopeTo.toLowerCase(),
  );
  const fromEmails = extractEmailAddresses(input.headers.get('from'));
  const fromEmail = fromEmails[0] ?? input.envelopeFrom.toLowerCase();

  return {
    bcc_address: input.envelopeTo.trim(),
    external_message_id: rawMsgId || `cf_bcc_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`,
    from_email: fromEmail,
    to_emails: toList.length > 0 ? toList : [fromEmail],
    subject,
    body_text: extractPlainTextFromRawMime(input.rawText),
    occurred_at: new Date().toISOString(),
  };
}

async function readStreamUtf8(stream: ReadableStream<Uint8Array>, maxBytes = 256_000): Promise<string> {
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
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

export function buildInboundReplyPayload(input: {
  envelopeTo: string;
  envelopeFrom: string;
  headers: Headers;
  rawText: string;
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

  const rawText = await readStreamUtf8(message.raw);
  const apiUrl = env.CRM_API_URL.replace(/\/+$/, '');
  const endpoint = isReply ? '/v1/mail/inbound/reply' : '/v1/mail/inbound/bcc';
  const payload = isReply
    ? buildInboundReplyPayload({
        envelopeTo: message.to,
        envelopeFrom: message.from,
        headers: message.headers,
        rawText,
      })
    : buildInboundBccPayload({
        envelopeTo: message.to,
        envelopeFrom: message.from,
        headers: message.headers,
        rawText,
      });

  const forwardSecret = env.BCC_FORWARD_BEARER_TOKEN?.trim() || env.CRM_BCC_FORWARD_SECRET?.trim();
  const resp = await fetchImpl(`${apiUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Archway-CRM-CF-Inbound-Router/1.2.1',
      ...(forwardSecret ? { authorization: `Bearer ${forwardSecret}` } : {}),
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok && resp.status === 401) {
    message.setReject?.(isReply ? 'Invalid signed Reply-To address signature' : 'Invalid signed BCC address signature');
  }
  return { forwarded: resp.ok, status: resp.status, route: isReply ? 'reply' : 'bcc' };
}

export function handleFetchRequest(request: Request, env: Env): Response {
  const url = new URL(request.url);
  if (url.pathname === '/healthz' || url.pathname === '/') {
    return new Response(
      JSON.stringify({
        ok: true,
        service: 'archway-crm-bcc-router',
        version: '1.2.1',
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
