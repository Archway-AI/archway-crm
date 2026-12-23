export interface Env {
  CRM_API_URL: string;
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

export async function handleEmailEvent(
  message: EmailMessageLike,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ forwarded: boolean; status: number }> {
  const localPart = (message.to.split('@')[0] ?? '').toLowerCase();
  if (!localPart.startsWith('bcc+')) {
    message.setReject?.('Address is not a signed Archway CRM BCC route');
    return { forwarded: false, status: 400 };
  }

  const rawText = await readStreamUtf8(message.raw);
  const payload = buildInboundBccPayload({
    envelopeTo: message.to,
    envelopeFrom: message.from,
    headers: message.headers,
    rawText,
  });

  const apiUrl = env.CRM_API_URL.replace(/\/+$/, '');
  const resp = await fetchImpl(`${apiUrl}/v1/mail/inbound/bcc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Archway-CRM-CF-BCC-Router/1.1',
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok && resp.status === 401) {
    message.setReject?.('Invalid signed BCC address signature');
  }
  return { forwarded: resp.ok, status: resp.status };
}

export function handleFetchRequest(request: Request, env: Env): Response {
  const url = new URL(request.url);
  if (url.pathname === '/healthz' || url.pathname === '/') {
    return new Response(
      JSON.stringify({
        ok: true,
        service: 'archway-crm-bcc-router',
        version: '1.2.0',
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
