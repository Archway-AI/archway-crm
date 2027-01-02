#!/usr/bin/env node
/**
 * Example 04: Standalone HMAC-SHA256 signed webhook receiver for Archway CRM.
 * Verifies the `x-archway-signature: t=<unix>,v1=<hex>` header using timingSafeEqual
 * with replay-window enforcement, then dispatches typed CRM events.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function signWebhookPayload(secret, rawBody, timestampUnix = Math.floor(Date.now() / 1000)) {
  const payload = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const digest = createHmac('sha256', secret).update(`${timestampUnix}.${payload}`).digest('hex');
  return `t=${timestampUnix},v1=${digest}`;
}

export function verifyWebhookSignature({
  secret,
  signatureHeader,
  rawBody,
  maxAgeSeconds = 300,
  nowUnixSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return { valid: false, reason: 'Missing x-archway-signature header' };
  }
  const parts = Object.fromEntries(
    signatureHeader
      .split(',')
      .map((seg) => seg.trim().split('=', 2))
      .filter((pair) => pair.length === 2),
  );
  const ts = Number(parts.t);
  const sigHex = parts.v1 ?? '';
  if (!Number.isFinite(ts) || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    return { valid: false, reason: 'Malformed x-archway-signature header' };
  }
  if (Math.abs(nowUnixSeconds - ts) > maxAgeSeconds) {
    return { valid: false, reason: 'Webhook timestamp outside replay window', timestamp: ts };
  }
  const payload = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expectedHex = createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
  const receivedBuf = Buffer.from(sigHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (receivedBuf.length !== expectedBuf.length || !timingSafeEqual(receivedBuf, expectedBuf)) {
    return { valid: false, reason: 'Signature digest mismatch', timestamp: ts };
  }
  return { valid: true, timestamp: ts };
}

export function dispatchCrmWebhookEvent(event) {
  const type = String(event?.event ?? event?.type ?? 'unknown');
  switch (type) {
    case 'crm_deal_won':
      return { handled: true, action: 'notify_finance_and_onboarding', event: type };
    case 'crm_subscription_created':
      return { handled: true, action: 'sync_billing_entitlements', event: type };
    case 'crm_approval_requested':
      return { handled: true, action: 'route_approval_alert', event: type };
    default:
      return { handled: false, action: 'ignored', event: type };
  }
}

export function createWebhookServer({
  secret,
  onEvent = dispatchCrmWebhookEvent,
  maxAgeSeconds = 300,
}) {
  return createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/webhooks/archway-crm') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const sigHeader = req.headers['x-archway-signature'];
      const verification = verifyWebhookSignature({
        secret,
        signatureHeader: Array.isArray(sigHeader) ? sigHeader[0] : sigHeader,
        rawBody,
        maxAgeSeconds,
      });
      if (!verification.valid) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'INVALID_SIGNATURE', reason: verification.reason }));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'INVALID_JSON' }));
        return;
      }
      const outcome = onEvent(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, verified_timestamp: verification.timestamp, outcome }));
    });
  });
}

async function runSelfTest() {
  const secret = process.env.ARCHWAY_WEBHOOK_SECRET ?? 'whsec_example_self_test_secret_32bytes';
  const server = createWebhookServer({ secret });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/webhooks/archway-crm`;
    const body = JSON.stringify({
      event: 'crm_deal_won',
      org_id: 'org_demo',
      data: { deal_id: 'deal_1', amount_cents: 4800000, currency: 'USD' },
    });

    const validRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-signature': signWebhookPayload(secret, body),
      },
      body,
    });
    const validJson = await validRes.json();

    const tamperedRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-signature': signWebhookPayload(secret, body),
      },
      body: JSON.stringify({ event: 'crm_deal_won', data: { amount_cents: 999999999 } }),
    });

    return {
      ok: validRes.status === 200 && tamperedRes.status === 401,
      example: '04-signed-webhook-receiver',
      valid_status: validRes.status,
      dispatched_action: validJson.outcome?.action ?? null,
      tampered_status: tamperedRes.status,
    };
  } finally {
    server.close();
  }
}

const isEntry =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntry) {
  if (process.argv.includes('--self-test')) {
    runSelfTest()
      .then((out) => {
        console.log(JSON.stringify(out, null, 2));
        process.exit(out.ok ? 0 : 1);
      })
      .catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      });
  } else {
    const secret = process.env.ARCHWAY_WEBHOOK_SECRET;
    if (!secret) {
      console.error('ARCHWAY_WEBHOOK_SECRET is required (or pass --self-test)');
      process.exit(2);
    }
    const port = Number(process.env.WEBHOOK_PORT ?? 4555);
    const server = createWebhookServer({ secret });
    server.listen(port, '127.0.0.1', () => {
      console.log(`Listening for signed Archway CRM webhooks at http://127.0.0.1:${port}/webhooks/archway-crm`);
    });
  }
}
