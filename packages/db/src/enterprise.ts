import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { allowedToolsSchema } from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import type { Pool } from 'pg';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

const AGENT_LAST_SEEN_MAX_KEYS = 2_000;
const AGENT_LAST_SEEN_THROTTLE_MS = 60_000;

const agentLastSeenByPool = new WeakMap<Pool, Map<string, number>>();

function getAgentLastSeenMap(pool: Pool): Map<string, number> {
  let map = agentLastSeenByPool.get(pool);
  if (!map) {
    map = new Map();
    agentLastSeenByPool.set(pool, map);
  }
  return map;
}

/**
 * Positive agent authentication caching is disabled so tool revocations, pauses,
 * and kill-switch activations take immediate effect across all replicas.
 * Retained as a no-op export for API compatibility.
 */
export function invalidateOrgAgentAuthCache(_pool: Pool, _orgId: string): void {}

export interface CrmWebhookShadowConfig {
  readonly enabled: boolean;
  readonly sinkUrl?: string | undefined;
}

function hasUnsafeShadowPath(rawPath: string): boolean {
  if (!rawPath) return false;
  if (rawPath.includes('\\') || /\/\/+/.test(rawPath)) return true;
  if (/%2f|%5c|%00/i.test(rawPath)) return true;
  for (const seg of rawPath.split('/')) {
    if (seg === '.' || seg === '..') return true;
    try {
      const dec = decodeURIComponent(seg);
      if (dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\')) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function normalizeWebhookShadowSinkUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || /[\s\p{Cc}\\]/u.test(trimmed)) {
    throw new CrmDomainError(500, 'INVALID_SHADOW_SINK_URL', 'CRM_SHADOW_SINK_URL must be a valid http(s) URL');
  }
  const schemeSep = trimmed.indexOf('://');
  const pathStart = schemeSep >= 0 ? trimmed.indexOf('/', schemeSep + 3) : -1;
  if (schemeSep < 0 || (pathStart >= 0 && hasUnsafeShadowPath(trimmed.slice(pathStart)))) {
    throw new CrmDomainError(500, 'INVALID_SHADOW_SINK_URL', 'CRM_SHADOW_SINK_URL has an invalid path');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CrmDomainError(500, 'INVALID_SHADOW_SINK_URL', 'CRM_SHADOW_SINK_URL is not a valid URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    hasUnsafeShadowPath(parsed.pathname) ||
    !parsed.hostname ||
    parsed.hostname.endsWith('.')
  ) {
    throw new CrmDomainError(
      500,
      'INVALID_SHADOW_SINK_URL',
      'CRM_SHADOW_SINK_URL must be a valid http(s) URL without credentials, query, fragment, or unsafe path segments',
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function sanitizeShadowWebhookTopic(topic: string): string {
  const cleaned = topic
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  return cleaned || 'event';
}

function stripUrlSecrets(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const PRIVATE_IP_BLOCKLIST = (() => {
  const bl = new BlockList();
  bl.addSubnet('0.0.0.0', 8, 'ipv4');
  bl.addSubnet('10.0.0.0', 8, 'ipv4');
  bl.addSubnet('100.64.0.0', 10, 'ipv4');
  bl.addSubnet('127.0.0.0', 8, 'ipv4');
  bl.addSubnet('169.254.0.0', 16, 'ipv4');
  bl.addSubnet('172.16.0.0', 12, 'ipv4');
  bl.addSubnet('192.0.0.0', 24, 'ipv4');
  bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('198.18.0.0', 15, 'ipv4');
  bl.addSubnet('224.0.0.0', 4, 'ipv4');
  bl.addSubnet('240.0.0.0', 4, 'ipv4');
  bl.addAddress('::', 'ipv6');
  bl.addAddress('::1', 'ipv6');
  bl.addSubnet('fc00::', 7, 'ipv6');
  bl.addSubnet('fe80::', 10, 'ipv6');
  bl.addSubnet('ff00::', 8, 'ipv6');
  bl.addSubnet('::ffff:0.0.0.0', 96, 'ipv6');
  bl.addSubnet('64:ff9b::', 96, 'ipv6');
  return bl;
})();

export interface WebhookSubscriptionInput {
  name: string;
  target_url: string;
  event_types: string[];
  max_retries?: number;
}

export interface WebhookEventPayload {
  schema?: string;
  event_id: string;
  org_id: string;
  event_name: string;
  occurred_at: string;
  source?: string;
  properties: Record<string, unknown>;
}

export interface AgentPrincipalInput {
  slug: string;
  display_name: string;
  role?: 'read_only' | 'rep' | 'admin';
  agent_profile?: 'general' | 'enrichment' | 'sdr' | 'deal_desk' | 'analyst';
  autonomy_rung?: 'shadow_mode' | 'human_approved' | 'bounded_autonomous';
  allowed_tools?: string[];
  max_mutations_per_hour?: number;
  max_auto_deal_cents?: number;
}

export { sha256Hex };

export function deriveWebhookSigningKey(masterSecret: string, orgId: string, subscriptionId: string): string {
  if (!masterSecret || masterSecret.length < 16) {
    throw new CrmDomainError(500, 'WEAK_SIGNING_SECRET', 'Webhook master signing secret must be at least 16 characters');
  }
  const mac = createHmac('sha256', masterSecret)
    .update(`archway-crm:whsec:v1:${orgId}:${subscriptionId}`)
    .digest('hex');
  return `whsec_${mac.slice(0, 48)}`;
}

export function signOutboundWebhookPayload(
  rawBody: string,
  signingKey: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const sig = createHmac('sha256', signingKey).update(`${nowSec}.${rawBody}`).digest('hex');
  return `t=${nowSec},v1=${sig}`;
}

export function isPrivateOrBlockedHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === 'localhost.localdomain' ||
    h === '0.0.0.0' ||
    h === '::' ||
    h === '::1' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal' ||
    h === 'metadata'
  ) {
    return true;
  }

  const ipVer = isIP(h);
  if (ipVer === 4) {
    return PRIVATE_IP_BLOCKLIST.check(h, 'ipv4');
  }
  if (ipVer === 6) {
    return PRIVATE_IP_BLOCKLIST.check(h, 'ipv6');
  }

  // Decimal/hex/octal single-number IPv4 obfuscation (e.g. 2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) {
    return true;
  }

  return false;
}

export async function assertSafeWebhookUrlResolved(
  rawUrl: string,
  opts: { allowPrivateUrls?: boolean; skipDnsCheck?: boolean } = {},
): Promise<URL> {
  const parsed = assertSafeWebhookUrl(rawUrl, opts);
  if (opts.allowPrivateUrls || opts.skipDnsCheck) return parsed;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isIP(host)) return parsed;
  try {
    const records = await dnsLookup(host, { all: true });
    for (const rec of records) {
      if (isPrivateOrBlockedHost(rec.address)) {
        throw new CrmDomainError(
          422,
          'SSRF_DNS_BLOCKED',
          `Webhook host '${host}' resolved to blocked address '${rec.address}'`,
        );
      }
    }
  } catch (err) {
    if (err instanceof CrmDomainError) throw err;
    throw new CrmDomainError(422, 'WEBHOOK_DNS_FAILED', `Could not resolve webhook host '${host}'`);
  }
  return parsed;
}

export function assertSafeWebhookUrl(rawUrl: string, opts: { allowPrivateUrls?: boolean } = {}): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CrmDomainError(422, 'INVALID_WEBHOOK_URL', 'Webhook target_url is not a valid URL');
  }

  if (parsed.protocol !== 'https:' && !(opts.allowPrivateUrls && parsed.protocol === 'http:')) {
    throw new CrmDomainError(
      422,
      'INSECURE_WEBHOOK_URL',
      'Webhook target_url must use https://',
    );
  }

  if (parsed.username || parsed.password) {
    throw new CrmDomainError(422, 'INVALID_WEBHOOK_URL', 'Webhook target_url must not contain embedded credentials');
  }

  if (!opts.allowPrivateUrls && isPrivateOrBlockedHost(parsed.hostname)) {
    throw new CrmDomainError(
      422,
      'SSRF_BLOCKED',
      `Webhook target host '${parsed.hostname}' resolves to a blocked private, loopback, or metadata address`,
    );
  }

  return parsed;
}

export function formatWebhookBodyForTarget(
  targetUrl: string,
  payloadObj: Record<string, unknown>,
  eventName: string,
  properties: Record<string, unknown>,
): string {
  const lower = targetUrl.toLowerCase();
  const isSlack = lower.includes('hooks.slack.com/');
  const isDiscord = lower.includes('discord.com/api/webhooks/') || lower.includes('discordapp.com/api/webhooks/');
  if (!isSlack && !isDiscord) return JSON.stringify(payloadObj);

  const label = eventName
    .replace(/^crm_/, '')
    .split('_')
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : ''))
    .join(' ');
  const detailParts = [
    typeof properties.title === 'string' ? properties.title : null,
    typeof properties.company_name === 'string' ? properties.company_name : null,
    typeof properties.guest_name === 'string' ? properties.guest_name : null,
    typeof properties.submitted_by_name === 'string' ? `by ${properties.submitted_by_name}` : null,
    typeof properties.score === 'number' ? `score ${properties.score}/100` : null,
    typeof properties.source === 'string' ? properties.source : null,
    typeof properties.message === 'string' ? properties.message : null,
  ].filter(Boolean);
  const summary = detailParts.length > 0 ? ` — ${detailParts.join(' · ')}` : '';
  const line = `[Archway CRM] ${label}${summary}`;
  return JSON.stringify(isSlack ? { ...payloadObj, text: line } : { ...payloadObj, content: line });
}

export function matchesWebhookEvent(patterns: string[], eventName: string): boolean {
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (p === '*' || p === eventName) return true;
    if (p.endsWith('*') && eventName.startsWith(p.slice(0, -1))) return true;
  }
  return false;
}

export function mintAgentApiKey(orgId: string): { rawKey: string; keyHash: string; keyPrefix: string } {
  if (!ORG_ID_RE.test(orgId)) {
    throw new CrmDomainError(400, 'INVALID_ORG_ID', `Invalid org_id '${orgId}'`);
  }
  const secretHex = randomBytes(24).toString('hex');
  const rawKey = `acrm_ag.${orgId}.${secretHex}`;
  return {
    rawKey,
    keyHash: sha256Hex(rawKey),
    keyPrefix: `${rawKey.slice(0, Math.min(rawKey.length, 24))}...`,
  };
}

export function parseAgentApiKeyOrg(rawKey: string): string | null {
  if (!rawKey.startsWith('acrm_ag.')) return null;
  const parts = rawKey.split('.');
  if (parts.length !== 3) return null;
  const [, orgId, hex] = parts;
  if (!orgId || !ORG_ID_RE.test(orgId)) return null;
  if (!hex || !/^[0-9a-f]{32,128}$/i.test(hex)) return null;
  return orgId;
}

function hydratePrincipalRow(row: Record<string, unknown>): Record<string, unknown> {
  const accepted = Number(row.accepted_decisions_count ?? 0);
  const declined = Number(row.declined_decisions_count ?? 0);
  const total = accepted + declined;
  const acceptanceRateBps = total > 0 ? Math.round((accepted * 10000) / total) : null;
  const currentRung = String(row.autonomy_rung ?? 'human_approved');
  const graduationEligible =
    currentRung === 'human_approved' && total >= 20 && acceptanceRateBps !== null && acceptanceRateBps >= 9500;
  return {
    ...row,
    max_mutations_per_hour: Number(row.max_mutations_per_hour ?? 0),
    max_auto_deal_cents: Number(row.max_auto_deal_cents ?? 0),
    accepted_decisions_count: accepted,
    declined_decisions_count: declined,
    total_decisions_count: total,
    acceptance_rate_bps: acceptanceRateBps,
    graduation_eligible: graduationEligible,
    recommended_autonomy_rung: graduationEligible ? 'bounded_autonomous' : currentRung,
  };
}

export class CrmEnterpriseRepository {
  private readonly defaultShadow: CrmWebhookShadowConfig | undefined;
  private readonly defaultShadowFetch: typeof fetch | undefined;

  constructor(
    private readonly pool: Pool,
    opts: { shadow?: CrmWebhookShadowConfig; shadowFetch?: typeof fetch } = {},
  ) {
    this.defaultShadow = opts.shadow;
    this.defaultShadowFetch = opts.shadowFetch;
  }

  async createWebhookSubscription(
    ctx: ActorContext,
    input: WebhookSubscriptionInput,
    masterSecret: string,
    opts: { allowPrivateUrls?: boolean } = {},
  ): Promise<{ subscription: Record<string, unknown>; signing_secret: string }> {
    assertSafeWebhookUrl(input.target_url, opts);

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const idRes = await client.query<{ id: string }>(`SELECT uuidv7() AS id`);
      const id = idRes.rows[0]!.id;
      const signingSecret = deriveWebhookSigningKey(masterSecret, ctx.orgId, id);
      const signingKeyHash = sha256Hex(signingSecret);

      const res = await client.query(
        `INSERT INTO public.crm_webhook_subscriptions
          (id, org_id, name, target_url, event_types_json, status, signing_key_hash, max_retries, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'active', $6, $7, $8)
         RETURNING id, org_id, name, target_url, event_types_json, status, max_retries, created_by, created_at, updated_at`,
        [
          id,
          ctx.orgId,
          input.name,
          input.target_url,
          JSON.stringify(input.event_types),
          signingKeyHash,
          input.max_retries ?? 5,
          ctx.actorId,
        ],
      );

      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'webhook_subscription', $2, 'create', $3, $4, $5, $6::jsonb)`,
        [
          ctx.orgId,
          id,
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          JSON.stringify({ name: input.name, target_url: input.target_url, event_types: input.event_types }),
        ],
      );

      return { subscription: res.rows[0]!, signing_secret: signingSecret };
    });
  }

  async listWebhookSubscriptions(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT id, org_id, name, target_url, event_types_json, status, max_retries, created_by, created_at, updated_at
       FROM public.crm_webhook_subscriptions
       ORDER BY created_at DESC`,
    );
    return res.rows;
  }

  async updateWebhookSubscription(
    ctx: ActorContext,
    id: string,
    patch: { name?: string; event_types?: string[]; status?: 'active' | 'paused' | 'disabled' },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const existing = await client.query(
        `SELECT id, name, event_types_json, status FROM public.crm_webhook_subscriptions WHERE id = $1`,
        [id],
      );
      if (existing.rowCount === 0) {
        throw new CrmDomainError(404, 'NOT_FOUND', `Webhook subscription '${id}' not found`);
      }
      const cur = existing.rows[0]!;
      const res = await client.query(
        `UPDATE public.crm_webhook_subscriptions
         SET name = $2,
             event_types_json = $3::jsonb,
             status = $4,
             updated_at = now()
         WHERE id = $1
         RETURNING id, org_id, name, target_url, event_types_json, status, max_retries, created_by, created_at, updated_at`,
        [
          id,
          patch.name ?? String(cur.name),
          JSON.stringify(patch.event_types ?? cur.event_types_json),
          patch.status ?? String(cur.status),
        ],
      );
      return res.rows[0]!;
    });
  }

  async deleteWebhookSubscription(ctx: ActorContext, id: string): Promise<{ deleted: true; id: string }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `DELETE FROM public.crm_webhook_subscriptions WHERE id = $1 RETURNING id`,
        [id],
      );
      if (res.rowCount === 0) {
        throw new CrmDomainError(404, 'NOT_FOUND', `Webhook subscription '${id}' not found`);
      }
      return { deleted: true as const, id };
    });
  }

  async dispatchWebhookEvent(
    orgId: string,
    event: WebhookEventPayload,
    masterSecret: string,
    opts: {
      fetchImpl?: typeof fetch;
      allowPrivateUrls?: boolean;
      timeoutMs?: number;
      shadow?: CrmWebhookShadowConfig;
    } = {},
  ): Promise<{ dispatched: number; delivered: number; retrying: number; deadLettered: number }> {
    const subsRes = await withOrgReadQuery<{
      id: string;
      target_url: string;
      event_types_json: string[];
      max_retries: number;
    }>(
      this.pool,
      orgId,
      `SELECT id, target_url, event_types_json, max_retries
       FROM public.crm_webhook_subscriptions
       WHERE status = 'active'`,
    );
    const subs = subsRes.rows;

    const matching = subs.filter((s) =>
      matchesWebhookEvent(Array.isArray(s.event_types_json) ? s.event_types_json : ['*'], event.event_name),
    );
    if (matching.length === 0) {
      return { dispatched: 0, delivered: 0, retrying: 0, deadLettered: 0 };
    }

    const effectiveShadow = opts.shadow ?? this.defaultShadow;
    const fetchImpl = effectiveShadow?.enabled
      ? (opts.fetchImpl ?? this.defaultShadowFetch ?? fetch)
      : (opts.fetchImpl ?? fetch);
    const timeoutMs = opts.timeoutMs ?? 8000;
    const payloadObj = {
      schema: 'archway.webhook.v1',
      event_id: event.event_id,
      org_id: orgId,
      event_name: event.event_name,
      occurred_at: event.occurred_at,
      source: 'archway-crm',
      properties: event.properties,
    };
    const rawBody = JSON.stringify(payloadObj);

    const deliveryIdBySubId = await withOrgTx(this.pool, orgId, async (client) => {
      const ins = await client.query<{ id: string; subscription_id: string }>(
        `INSERT INTO public.crm_webhook_deliveries
          (org_id, subscription_id, event_id, event_name, payload_json, status, attempts, max_attempts, next_retry_at)
         SELECT $1, u.sub_id, $2, $3, $4::jsonb, 'pending', 1, u.max_attempts, now() + interval '1 minute'
         FROM unnest($5::uuid[], $6::smallint[]) WITH ORDINALITY AS u(sub_id, max_attempts, ord)
         ORDER BY u.ord
         RETURNING id, subscription_id`,
        [
          orgId,
          event.event_id,
          event.event_name,
          rawBody,
          matching.map((s) => s.id),
          matching.map((s) => Math.max(1, Number(s.max_retries ?? 5))),
        ],
      );
      return new Map(ins.rows.map((r) => [r.subscription_id, r.id]));
    });

    const outcomes: Array<{
      id: string;
      status: 'delivered' | 'retrying' | 'dead_letter';
      httpStatus: number | null;
      lastError: string | null;
      nextRetryAt: string | null;
    }> = [];

    let delivered = 0;
    let retrying = 0;
    let deadLettered = 0;
    let loopErr: unknown = null;

    try {
      for (const sub of matching) {
        let status: 'delivered' | 'retrying' | 'dead_letter' = 'delivered';
        let httpStatus: number | null = null;
        let lastError: string | null = null;
        let nextRetryAt: string | null = null;
        const maxAttempts = Math.max(1, Number(sub.max_retries ?? 5));
        const deliveryId = deliveryIdBySubId.get(sub.id)!;

        if (effectiveShadow?.enabled) {
          const topic = sanitizeShadowWebhookTopic(event.event_name);
          const safeTarget = stripUrlSecrets(sub.target_url);
          if (!effectiveShadow.sinkUrl) {
            httpStatus = 200;
            console.info(
              'crm_shadow_webhook_intercepted',
              JSON.stringify({ orgId, deliveryId, topic, originalTarget: safeTarget }),
            );
          } else {
            try {
              const cleanSink = normalizeWebhookShadowSinkUrl(effectiveShadow.sinkUrl);
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), timeoutMs);
              try {
                const resp = await fetchImpl(`${cleanSink}/webhook/crm/${encodeURIComponent(topic)}`, {
                  method: 'POST',
                  redirect: 'error',
                  headers: {
                    'content-type': 'application/json',
                    'user-agent': 'Archway-CRM-Webhooks/0.8',
                    'x-archway-shadow-sink': '1',
                    'x-archway-shadow-service': 'archway-crm',
                    'x-archway-shadow-topic': topic,
                    'x-archway-shadow-target': safeTarget,
                    'x-archway-event': event.event_name,
                    'x-archway-delivery-id': deliveryId,
                  },
                  body: JSON.stringify({
                    shadow: true,
                    service: 'archway-crm',
                    receiptId: `shdw_crm_wh_${randomUUID()}`,
                    topic,
                    originalTarget: safeTarget,
                    deliveryId,
                    payload: payloadObj,
                  }),
                  signal: controller.signal,
                });
                await resp.body?.cancel().catch(() => {});
                httpStatus = resp.status;
                if (!resp.ok) {
                  lastError = `SHADOW_SINK_HTTP_${resp.status}`;
                  status = maxAttempts > 1 ? 'retrying' : 'dead_letter';
                  if (status === 'retrying') {
                    nextRetryAt = new Date(Date.now() + 30_000).toISOString();
                  }
                }
              } finally {
                clearTimeout(timer);
              }
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
              status = maxAttempts > 1 ? 'retrying' : 'dead_letter';
              if (status === 'retrying') {
                nextRetryAt = new Date(Date.now() + 30_000).toISOString();
              }
            }
          }
        } else {
          try {
            await assertSafeWebhookUrlResolved(sub.target_url, {
              allowPrivateUrls: opts.allowPrivateUrls,
              skipDnsCheck: Boolean(opts.fetchImpl),
            });
            const deliveryBody = formatWebhookBodyForTarget(sub.target_url, payloadObj, event.event_name, event.properties);
            const signingKey = deriveWebhookSigningKey(masterSecret, orgId, sub.id);
            const signature = signOutboundWebhookPayload(deliveryBody, signingKey);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
              const resp = await fetchImpl(sub.target_url, {
                method: 'POST',
                redirect: 'manual',
                headers: {
                  'content-type': 'application/json',
                  'user-agent': 'Archway-CRM-Webhooks/0.8',
                  'x-archway-signature': signature,
                  'x-archway-event': event.event_name,
                  'x-archway-delivery-id': deliveryId,
                },
                body: deliveryBody,
                signal: controller.signal,
              });
              httpStatus = resp.status;
              if (resp.status >= 300 && resp.status < 400) {
                lastError = `REDIRECT_BLOCKED (HTTP ${resp.status})`;
                status = 'dead_letter';
              } else if (!resp.ok) {
                lastError = `HTTP ${resp.status}`;
                status = maxAttempts > 1 ? 'retrying' : 'dead_letter';
                if (status === 'retrying') {
                  nextRetryAt = new Date(Date.now() + 30_000).toISOString();
                }
              }
            } finally {
              clearTimeout(timer);
            }
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
            status = maxAttempts > 1 ? 'retrying' : 'dead_letter';
            if (status === 'retrying') {
              nextRetryAt = new Date(Date.now() + 30_000).toISOString();
            }
          }
        }

        if (status === 'delivered') delivered += 1;
        else if (status === 'retrying') retrying += 1;
        else deadLettered += 1;

        outcomes.push({ id: deliveryId, status, httpStatus, lastError, nextRetryAt });
      }
    } catch (err) {
      loopErr = err;
      throw err;
    } finally {
      if (outcomes.length > 0) {
        try {
          await withOrgTx(this.pool, orgId, async (client) => {
            await client.query(
              `UPDATE public.crm_webhook_deliveries d
               SET status = u.status,
                   http_status = u.http_status,
                   last_error = u.last_error,
                   next_retry_at = u.next_retry_at,
                   delivered_at = CASE WHEN u.status = 'delivered' THEN now() ELSE NULL END,
                   updated_at = now()
               FROM unnest($1::uuid[], $2::text[], $3::int[], $4::text[], $5::timestamptz[])
                 AS u(id, status, http_status, last_error, next_retry_at)
               WHERE d.id = u.id`,
              [
                outcomes.map((o) => o.id),
                outcomes.map((o) => o.status),
                outcomes.map((o) => o.httpStatus),
                outcomes.map((o) => o.lastError),
                outcomes.map((o) => o.nextRetryAt),
              ],
            );
          });
        } catch (flushErr) {
          if (!loopErr) throw flushErr;
        }
      }
    }

    return { dispatched: matching.length, delivered, retrying, deadLettered };
  }

  async listWebhookDeliveries(
    ctx: ActorContext,
    opts: { subscriptionId?: string; status?: string; limit?: number } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.subscriptionId) {
      params.push(opts.subscriptionId);
      clauses.push(`d.subscription_id = $${params.length}`);
    }
    if (opts.status) {
      params.push(opts.status);
      clauses.push(`d.status = $${params.length}`);
    }
    params.push(limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT d.id, d.subscription_id, s.name AS subscription_name, s.target_url,
              d.event_id, d.event_name, d.status, d.http_status, d.attempts, d.max_attempts,
              d.next_retry_at, d.last_error, d.delivered_at, d.created_at
       FROM public.crm_webhook_deliveries d
       JOIN public.crm_webhook_subscriptions s ON s.id = d.subscription_id
       ${where}
       ORDER BY d.created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows;
  }

  async testWebhookSubscription(
    ctx: ActorContext,
    subscriptionId: string,
    masterSecret: string,
    opts: {
      fetchImpl?: typeof fetch;
      allowPrivateUrls?: boolean;
      timeoutMs?: number;
      shadow?: CrmWebhookShadowConfig;
    } = {},
  ): Promise<Record<string, unknown>> {
    const subRes = await withOrgReadQuery<{ id: string; name: string; target_url: string; status: string }>(
      this.pool,
      ctx.orgId,
      `SELECT id, name, target_url, status FROM public.crm_webhook_subscriptions WHERE id = $1 LIMIT 1`,
      [subscriptionId],
    );
    const sub = subRes.rows[0];
    if (!sub) {
      throw new CrmDomainError(404, 'NOT_FOUND', `Webhook subscription '${subscriptionId}' not found`);
    }
    const eventId = `test_${randomUUID()}`;
    const occurredAt = new Date().toISOString();
    const properties = {
      subscription_name: sub.name,
      triggered_by: ctx.actorId,
      message: 'Live test ping from Archway CRM Team Alerts Studio',
    };
    const payloadObj = {
      schema: 'archway.webhook.v1',
      event_id: eventId,
      org_id: ctx.orgId,
      event_name: 'crm_webhook_test',
      occurred_at: occurredAt,
      source: 'archway-crm',
      properties,
    };
    const deliveryBody = formatWebhookBodyForTarget(sub.target_url, payloadObj, 'crm_webhook_test', properties);
    const deliveryId = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO public.crm_webhook_deliveries
          (org_id, subscription_id, event_id, event_name, payload_json, status, attempts, max_attempts)
         VALUES ($1, $2, $3, 'crm_webhook_test', $4::jsonb, 'pending', 1, 1)
         RETURNING id`,
        [ctx.orgId, sub.id, eventId, deliveryBody],
      );
      return ins.rows[0]!.id;
    });

    const effectiveShadow = opts.shadow ?? this.defaultShadow;
    const fetchImpl = effectiveShadow?.enabled
      ? (opts.fetchImpl ?? this.defaultShadowFetch ?? fetch)
      : (opts.fetchImpl ?? fetch);
    const timeoutMs = opts.timeoutMs ?? 8000;
    let status: 'delivered' | 'dead_letter' = 'delivered';
    let httpStatus: number | null = null;
    let lastError: string | null = null;

    if (effectiveShadow?.enabled && !effectiveShadow.sinkUrl) {
      httpStatus = 200;
    } else {
      try {
        await assertSafeWebhookUrlResolved(sub.target_url, {
          allowPrivateUrls: opts.allowPrivateUrls,
          skipDnsCheck: Boolean(opts.fetchImpl),
        });
        const signingKey = deriveWebhookSigningKey(masterSecret, ctx.orgId, sub.id);
        const signature = signOutboundWebhookPayload(deliveryBody, signingKey);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const resp = await fetchImpl(sub.target_url, {
            method: 'POST',
            redirect: 'manual',
            headers: {
              'content-type': 'application/json',
              'user-agent': 'Archway-CRM-Webhooks/0.8',
              'x-archway-signature': signature,
              'x-archway-event': 'crm_webhook_test',
              'x-archway-delivery-id': deliveryId,
            },
            body: deliveryBody,
            signal: controller.signal,
          });
          httpStatus = resp.status;
          if (resp.status >= 300 && resp.status < 400) {
            lastError = `REDIRECT_BLOCKED (HTTP ${resp.status})`;
            status = 'dead_letter';
          } else if (!resp.ok) {
            lastError = `HTTP ${resp.status}`;
            status = 'dead_letter';
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        status = 'dead_letter';
      }
    }

    const updated = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      const u = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_webhook_deliveries
         SET status = $2,
             http_status = $3,
             last_error = $4,
             delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END
         WHERE id = $1
         RETURNING id, subscription_id, event_id, event_name, status, http_status, last_error, delivered_at, created_at`,
        [deliveryId, status, httpStatus, lastError],
      );
      return u.rows[0]!;
    });
    return updated;
  }

  async replayWebhookDelivery(
    ctx: ActorContext,
    deliveryId: string,
    masterSecret: string,
    opts: {
      fetchImpl?: typeof fetch;
      allowPrivateUrls?: boolean;
      timeoutMs?: number;
      shadow?: CrmWebhookShadowConfig;
    } = {},
  ): Promise<Record<string, unknown>> {
    const rowRes = await withOrgReadQuery<{
      id: string;
      subscription_id: string;
      subscription_status: string;
      target_url: string;
      event_name: string;
      payload_json: Record<string, unknown>;
      attempts: number;
      max_attempts: number;
    }>(
      this.pool,
      ctx.orgId,
      `SELECT d.id, d.subscription_id, s.status AS subscription_status, s.target_url,
              d.event_name, d.payload_json, d.attempts, d.max_attempts
       FROM public.crm_webhook_deliveries d
       JOIN public.crm_webhook_subscriptions s ON s.id = d.subscription_id
       WHERE d.id = $1`,
      [deliveryId],
    );
    const row = rowRes.rows[0] ?? null;

    if (!row) {
      throw new CrmDomainError(404, 'NOT_FOUND', `Webhook delivery '${deliveryId}' not found`);
    }
    if (row.subscription_status !== 'active') {
      throw new CrmDomainError(
        409,
        'SUBSCRIPTION_INACTIVE',
        `Cannot deliver to ${row.subscription_status} webhook subscription`,
      );
    }

    const effectiveShadow = opts.shadow ?? this.defaultShadow;
    const rawBody = JSON.stringify(row.payload_json);
    const fetchImpl = effectiveShadow?.enabled
      ? (opts.fetchImpl ?? this.defaultShadowFetch ?? fetch)
      : (opts.fetchImpl ?? fetch);
    const timeoutMs = opts.timeoutMs ?? 8000;
    const nextAttempts = Number(row.attempts) + 1;

    let status: 'delivered' | 'retrying' | 'dead_letter' = 'delivered';
    let httpStatus: number | null = null;
    let lastError: string | null = null;
    let nextRetryAt: string | null = null;

    if (effectiveShadow?.enabled) {
      const topic = sanitizeShadowWebhookTopic(row.event_name);
      const safeTarget = stripUrlSecrets(row.target_url);
      if (!effectiveShadow.sinkUrl) {
        httpStatus = 200;
        console.info(
          'crm_shadow_webhook_intercepted',
          JSON.stringify({ orgId: ctx.orgId, deliveryId: row.id, topic, replay: true, originalTarget: safeTarget }),
        );
      } else {
        try {
          const cleanSink = normalizeWebhookShadowSinkUrl(effectiveShadow.sinkUrl);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const resp = await fetchImpl(`${cleanSink}/webhook/crm/${encodeURIComponent(topic)}`, {
              method: 'POST',
              redirect: 'error',
              headers: {
                'content-type': 'application/json',
                'user-agent': 'Archway-CRM-Webhooks/0.8',
                'x-archway-shadow-sink': '1',
                'x-archway-shadow-service': 'archway-crm',
                'x-archway-shadow-topic': topic,
                'x-archway-shadow-target': safeTarget,
                'x-archway-event': row.event_name,
                'x-archway-delivery-id': row.id,
                'x-archway-replay': 'true',
              },
              body: JSON.stringify({
                shadow: true,
                service: 'archway-crm',
                receiptId: `shdw_crm_wh_${randomUUID()}`,
                topic,
                originalTarget: safeTarget,
                deliveryId: row.id,
                replay: true,
                payload: row.payload_json,
              }),
              signal: controller.signal,
            });
            await resp.body?.cancel().catch(() => {});
            httpStatus = resp.status;
            if (!resp.ok) {
              lastError = `SHADOW_SINK_HTTP_${resp.status}`;
              status = nextAttempts < Number(row.max_attempts) ? 'retrying' : 'dead_letter';
              if (status === 'retrying') {
                const backoffSec = Math.min(3600, 30 * 2 ** (nextAttempts - 1));
                nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
              }
            }
          } finally {
            clearTimeout(timer);
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          status = nextAttempts < Number(row.max_attempts) ? 'retrying' : 'dead_letter';
          if (status === 'retrying') {
            const backoffSec = Math.min(3600, 30 * 2 ** (nextAttempts - 1));
            nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
          }
        }
      }
    } else {
      const signingKey = deriveWebhookSigningKey(masterSecret, ctx.orgId, row.subscription_id);
      const signature = signOutboundWebhookPayload(rawBody, signingKey);
      try {
        await assertSafeWebhookUrlResolved(row.target_url, {
          allowPrivateUrls: opts.allowPrivateUrls,
          skipDnsCheck: Boolean(opts.fetchImpl),
        });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const resp = await fetchImpl(row.target_url, {
            method: 'POST',
            redirect: 'manual',
            headers: {
              'content-type': 'application/json',
              'user-agent': 'Archway-CRM-Webhooks/0.8',
              'x-archway-signature': signature,
              'x-archway-event': row.event_name,
              'x-archway-delivery-id': row.id,
              'x-archway-replay': 'true',
            },
            body: rawBody,
            signal: controller.signal,
          });
          httpStatus = resp.status;
          if (resp.status >= 300 && resp.status < 400) {
            lastError = `REDIRECT_BLOCKED (HTTP ${resp.status})`;
            status = 'dead_letter';
          } else if (!resp.ok) {
            lastError = `HTTP ${resp.status}`;
            status = nextAttempts < Number(row.max_attempts) ? 'retrying' : 'dead_letter';
            if (status === 'retrying') {
              const backoffSec = Math.min(3600, 30 * 2 ** (nextAttempts - 1));
              nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        const isBlocked = err instanceof CrmDomainError && (err.code === 'SSRF_BLOCKED' || err.code === 'SSRF_DNS_BLOCKED');
        status = !isBlocked && nextAttempts < Number(row.max_attempts) ? 'retrying' : 'dead_letter';
        if (status === 'retrying') {
          const backoffSec = Math.min(3600, 30 * 2 ** (nextAttempts - 1));
          nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
        }
      }
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const upd = await client.query(
        `UPDATE public.crm_webhook_deliveries
         SET status = $2,
             http_status = $3,
             attempts = $4,
             last_error = $5,
             next_retry_at = $6::timestamptz,
             delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END,
             updated_at = now()
         WHERE id = $1
         RETURNING id, subscription_id, event_id, event_name, status, http_status, attempts, max_attempts, next_retry_at, last_error, delivered_at, updated_at`,
        [deliveryId, status, httpStatus, nextAttempts, lastError, nextRetryAt],
      );
      return upd.rows[0]!;
    });
  }

  async sweepRetryableWebhookDeliveries(
    orgId: string,
    masterSecret: string,
    opts: {
      fetchImpl?: typeof fetch;
      allowPrivateUrls?: boolean;
      limit?: number;
      shadow?: CrmWebhookShadowConfig;
    } = {},
  ): Promise<{ attempted: number; delivered: number; failed: number }> {
    const dueIds = await withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<{ id: string }>(
        `WITH claimed AS (
           SELECT d.id
           FROM public.crm_webhook_deliveries d
           JOIN public.crm_webhook_subscriptions s ON s.org_id = d.org_id AND s.id = d.subscription_id
           WHERE s.status = 'active'
             AND d.status IN ('pending', 'retrying')
             AND (d.next_retry_at IS NULL OR d.next_retry_at <= now())
           ORDER BY d.next_retry_at ASC NULLS FIRST
           LIMIT $1
           FOR UPDATE OF d SKIP LOCKED
         )
         UPDATE public.crm_webhook_deliveries d
         SET next_retry_at = now() + interval '2 minutes', updated_at = now()
         FROM claimed
         WHERE d.id = claimed.id
         RETURNING d.id`,
        [opts.limit ?? 25],
      );
      return res.rows.map((r) => r.id);
    });

    const systemCtx: ActorContext = {
      orgId,
      actorId: 'webhook_retry_worker',
      actorKind: 'flow',
      sourceKind: 'flow',
      role: 'admin',
      teamIds: [],
    };

    let delivered = 0;
    let failed = 0;
    for (const id of dueIds) {
      const updated = await this.replayWebhookDelivery(systemCtx, id, masterSecret, opts);
      if (updated.status === 'delivered') delivered += 1;
      else failed += 1;
    }
    return { attempted: dueIds.length, delivered, failed };
  }

  async createAgentPrincipal(
    ctx: ActorContext,
    input: AgentPrincipalInput,
  ): Promise<{ principal: Record<string, unknown>; api_key: string }> {
    const allowedTools = allowedToolsSchema.parse(input.allowed_tools ?? []);
    const minted = mintAgentApiKey(ctx.orgId);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_agent_principals
          (org_id, slug, display_name, role, agent_profile, key_hash, key_prefix,
           autonomy_rung, allowed_tools_json, max_mutations_per_hour, max_auto_deal_cents, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
         RETURNING id, org_id, slug, display_name, role, agent_profile, key_prefix,
                   autonomy_rung, allowed_tools_json, max_mutations_per_hour, max_auto_deal_cents,
                   accepted_decisions_count, declined_decisions_count, status, killed_reason,
                   last_seen_at, created_by, created_at, updated_at`,
        [
          ctx.orgId,
          input.slug,
          input.display_name,
          input.role ?? 'rep',
          input.agent_profile ?? 'general',
          minted.keyHash,
          minted.keyPrefix,
          input.autonomy_rung ?? 'human_approved',
          JSON.stringify(allowedTools),
          input.max_mutations_per_hour ?? 120,
          input.max_auto_deal_cents ?? 0,
          ctx.actorId,
        ],
      );
      const principal = hydratePrincipalRow(res.rows[0]!);
      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'agent_principal', $2, 'create', $3, $4, $5, $6::jsonb)`,
        [
          ctx.orgId,
          String(principal.id),
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          JSON.stringify({ slug: input.slug, autonomy_rung: principal.autonomy_rung, allowed_tools: allowedTools }),
        ],
      );
      return { principal, api_key: minted.rawKey };
    });
  }

  async listAgentPrincipals(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT id, org_id, slug, display_name, role, agent_profile, key_prefix,
              autonomy_rung, allowed_tools_json, max_mutations_per_hour, max_auto_deal_cents,
              accepted_decisions_count, declined_decisions_count, status, killed_reason,
              last_seen_at, created_by, created_at, updated_at
       FROM public.crm_agent_principals
       ORDER BY created_at DESC`,
    );
    return res.rows.map(hydratePrincipalRow);
  }

  /**
   * 1-RTT single-connection read for `/v1/governance/bootstrap`, collapsing 11
   * separate governance, coordination, eval, and integration table reads into
   * one JSONB payload so a single page load does not exhaust the Postgres pool.
   */
  async getGovernanceCoreBootstrap(ctx: ActorContext): Promise<{
    principals: Array<Record<string, unknown>>;
    subscriptions: Array<Record<string, unknown>>;
    deliveries: Array<Record<string, unknown>>;
    runs: Array<Record<string, unknown>>;
    leases: Array<Record<string, unknown>>;
    agent_runs: Array<Record<string, unknown>>;
    mcp_connectors: Array<Record<string, unknown>>;
    eval_runs: Array<Record<string, unknown>>;
    bindings: Array<Record<string, unknown>>;
    mailboxes: Array<Record<string, unknown>>;
    calendars: Array<Record<string, unknown>>;
  }> {
    if (ctx.agentPrincipal || ctx.actorKind === 'agent') {
      throw new CrmDomainError(
        403,
        'AGENT_ADMIN_FORBIDDEN',
        'Agent principals cannot access org governance bootstrap metadata',
      );
    }
    const res = await withOrgReadQuery<{
      payload: {
        principals: Array<Record<string, unknown>>;
        subscriptions: Array<Record<string, unknown>>;
        deliveries: Array<Record<string, unknown>>;
        runs: Array<Record<string, unknown>>;
        leases: Array<Record<string, unknown>>;
        agent_runs: Array<Record<string, unknown>>;
        mcp_connectors: Array<Record<string, unknown>>;
        eval_runs: Array<Record<string, unknown>>;
        bindings: Array<Record<string, unknown>>;
        mailboxes: Array<Record<string, unknown>>;
        calendars: Array<Record<string, unknown>>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'principals', COALESCE((
           SELECT jsonb_agg(row_to_json(p) ORDER BY p.created_at DESC)
           FROM (
             SELECT id, org_id, slug, display_name, role, agent_profile, key_prefix,
                    autonomy_rung, allowed_tools_json, max_mutations_per_hour, max_auto_deal_cents,
                    accepted_decisions_count, declined_decisions_count, status, killed_reason,
                    last_seen_at, created_by, created_at, updated_at
             FROM public.crm_agent_principals
             ORDER BY created_at DESC
           ) p
         ), '[]'::jsonb),
         'subscriptions', COALESCE((
           SELECT jsonb_agg(row_to_json(s) ORDER BY s.created_at DESC)
           FROM (
             SELECT id, org_id, name, target_url, event_types_json, status, max_retries, created_by, created_at, updated_at
             FROM public.crm_webhook_subscriptions
             ORDER BY created_at DESC
           ) s
         ), '[]'::jsonb),
         'deliveries', COALESCE((
           SELECT jsonb_agg(row_to_json(d) ORDER BY d.created_at DESC)
           FROM (
             SELECT d.id, d.subscription_id, s.name AS subscription_name, s.target_url,
                    d.event_id, d.event_name, d.status, d.http_status, d.attempts, d.max_attempts,
                    d.next_retry_at, d.last_error, d.delivered_at, d.created_at
             FROM public.crm_webhook_deliveries d
             JOIN public.crm_webhook_subscriptions s ON s.id = d.subscription_id
             ORDER BY d.created_at DESC
             LIMIT 20
           ) d
         ), '[]'::jsonb),
         'runs', COALESCE((
           SELECT jsonb_agg(row_to_json(r) ORDER BY r.started_at DESC)
           FROM (SELECT * FROM public.crm_playbook_runs ORDER BY started_at DESC LIMIT 30) r
         ), '[]'::jsonb),
         'leases', COALESCE((
           SELECT jsonb_agg(row_to_json(l) ORDER BY l.expires_at ASC)
           FROM (
             SELECT id, org_id, object_slug, record_id, holder_agent_slug, purpose, expires_at, created_at, updated_at
             FROM public.crm_agent_leases
             WHERE expires_at > now()
             ORDER BY expires_at ASC
             LIMIT 100
           ) l
         ), '[]'::jsonb),
         'agent_runs', COALESCE((
           SELECT jsonb_agg(row_to_json(ar) ORDER BY ar.created_at DESC)
           FROM (SELECT * FROM public.crm_agent_runs ORDER BY created_at DESC LIMIT 20) ar
         ), '[]'::jsonb),
         'mcp_connectors', COALESCE((
           SELECT jsonb_agg(row_to_json(mc) ORDER BY mc.slug ASC)
           FROM (SELECT * FROM public.crm_mcp_connectors ORDER BY slug ASC) mc
         ), '[]'::jsonb),
         'eval_runs', COALESCE((
           SELECT jsonb_agg(row_to_json(ev) ORDER BY ev.created_at DESC, ev.id DESC)
           FROM (
             SELECT id, org_id, agent_slug, model_label, dataset_name, case_count, accuracy_bps,
                    opt_out_compliance_bps, stage_gate_violation_count, avg_latency_ms, passed_promotion_gate,
                    results_json, created_by, created_at
             FROM public.crm_agent_eval_runs
             ORDER BY created_at DESC, id DESC
             LIMIT 50
           ) ev
         ), '[]'::jsonb),
         'bindings', COALESCE((
           SELECT jsonb_agg(row_to_json(b) ORDER BY b.updated_at DESC)
           FROM (
             SELECT id, owner_id, binding_ref, provider, account_email, scopes_json,
                    token_expires_at::text AS token_expires_at, status, last_refreshed_at::text AS last_refreshed_at,
                    last_error, created_at::text AS created_at, updated_at::text AS updated_at
             FROM public.crm_oauth_sealed_bindings
             ORDER BY updated_at DESC
           ) b
         ), '[]'::jsonb),
         'mailboxes', COALESCE((
           SELECT jsonb_agg(row_to_json(mb) ORDER BY mb.created_at DESC)
           FROM (SELECT * FROM public.crm_mailboxes ORDER BY created_at DESC) mb
         ), '[]'::jsonb),
         'calendars', COALESCE((
           SELECT jsonb_agg(row_to_json(cal) ORDER BY cal.updated_at DESC)
           FROM (SELECT * FROM public.crm_calendar_connections ORDER BY updated_at DESC) cal
         ), '[]'::jsonb)
       ) AS payload`,
    );
    const p = res.rows[0]?.payload;
    return {
      principals: (p?.principals ?? []).map(hydratePrincipalRow),
      subscriptions: p?.subscriptions ?? [],
      deliveries: p?.deliveries ?? [],
      runs: p?.runs ?? [],
      leases: p?.leases ?? [],
      agent_runs: p?.agent_runs ?? [],
      mcp_connectors: p?.mcp_connectors ?? [],
      eval_runs: p?.eval_runs ?? [],
      bindings: p?.bindings ?? [],
      mailboxes: p?.mailboxes ?? [],
      calendars: p?.calendars ?? [],
    };
  }

  async updateAgentPrincipal(
    ctx: ActorContext,
    id: string,
    patch: {
      display_name?: string;
      autonomy_rung?: 'shadow_mode' | 'human_approved' | 'bounded_autonomous';
      allowed_tools?: string[];
      max_mutations_per_hour?: number;
      max_auto_deal_cents?: number;
      status?: 'active' | 'paused' | 'killed';
      killed_reason?: string;
    },
  ): Promise<Record<string, unknown>> {
    const validatedAllowedTools =
      patch.allowed_tools !== undefined ? allowedToolsSchema.parse(patch.allowed_tools) : undefined;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      // Lock the principal row before applying partial updates so concurrent
      // revocations or kill-switch transitions cannot be overwritten by stale writes.
      const curRes = await client.query<{ id: string; status: string; killed_reason: string | null }>(
        `SELECT id, status, killed_reason FROM public.crm_agent_principals WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (curRes.rowCount === 0) {
        throw new CrmDomainError(404, 'NOT_FOUND', `Agent principal '${id}' not found`);
      }
      const cur = curRes.rows[0]!;

      const setClauses: string[] = [];
      const params: unknown[] = [id];
      const pushParam = (val: unknown): string => {
        params.push(val);
        return `$${params.length}`;
      };

      if (patch.display_name !== undefined) {
        setClauses.push(`display_name = ${pushParam(patch.display_name)}`);
      }
      if (patch.autonomy_rung !== undefined) {
        setClauses.push(`autonomy_rung = ${pushParam(patch.autonomy_rung)}`);
      }
      if (validatedAllowedTools !== undefined) {
        setClauses.push(`allowed_tools_json = ${pushParam(JSON.stringify(validatedAllowedTools))}::jsonb`);
      }
      if (patch.max_mutations_per_hour !== undefined) {
        setClauses.push(`max_mutations_per_hour = ${pushParam(patch.max_mutations_per_hour)}`);
      }
      if (patch.max_auto_deal_cents !== undefined) {
        setClauses.push(`max_auto_deal_cents = ${pushParam(patch.max_auto_deal_cents)}`);
      }
      if (patch.status !== undefined) {
        setClauses.push(`status = ${pushParam(patch.status)}`);
        if (patch.status === 'active') {
          setClauses.push(`killed_reason = NULL`);
        } else if (patch.killed_reason !== undefined) {
          setClauses.push(`killed_reason = ${pushParam(patch.killed_reason)}`);
        }
      } else if (patch.killed_reason !== undefined) {
        setClauses.push(
          `killed_reason = ${pushParam(String(cur.status) === 'active' ? null : patch.killed_reason)}`,
        );
      }
      setClauses.push(`updated_at = now()`);

      const upd = await client.query(
        `UPDATE public.crm_agent_principals
         SET ${setClauses.join(', ')}
         WHERE id = $1
         RETURNING id, org_id, slug, display_name, role, agent_profile, key_prefix,
                   autonomy_rung, allowed_tools_json, max_mutations_per_hour, max_auto_deal_cents,
                   accepted_decisions_count, declined_decisions_count, status, killed_reason,
                   last_seen_at, created_by, created_at, updated_at`,
        params,
      );

      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'agent_principal', $2, 'update', $3, $4, $5, $6::jsonb)`,
        [ctx.orgId, id, ctx.sourceKind, ctx.actorKind, ctx.actorId, JSON.stringify(patch)],
      );

      return hydratePrincipalRow(upd.rows[0]!);
    });
  }

  async killAllAgents(
    ctx: ActorContext,
    reason = 'Emergency org-wide kill switch activated',
  ): Promise<{ killed_count: number; killed_slugs: string[]; reason: string }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<{ id: string; slug: string }>(
        `WITH killed AS (
           UPDATE public.crm_agent_principals
           SET status = 'killed', killed_reason = $2, updated_at = now()
           WHERE status <> 'killed'
           RETURNING id, slug
         ),
         audited AS (
           INSERT INTO public.crm_audit_events
             (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
           SELECT $1, 'agent_principal', k.id, 'kill_switch', $3, $4, $5,
                  jsonb_build_object('slug', k.slug, 'reason', $2::text)
           FROM killed k
         )
         SELECT id, slug FROM killed`,
        [ctx.orgId, reason, ctx.sourceKind, ctx.actorKind, ctx.actorId],
      );
      return {
        killed_count: res.rowCount ?? res.rows.length,
        killed_slugs: res.rows.map((r) => r.slug),
        reason,
      };
    });
  }

  async recordAgentDecisionOutcome(ctx: ActorContext, slug: string, accepted: boolean): Promise<void> {
    await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(
        accepted
          ? `UPDATE public.crm_agent_principals SET accepted_decisions_count = accepted_decisions_count + 1, updated_at = now() WHERE slug = $1`
          : `UPDATE public.crm_agent_principals SET declined_decisions_count = declined_decisions_count + 1, updated_at = now() WHERE slug = $1`,
        [slug],
      );
    });
  }

  private touchAgentLastSeenAsync(orgId: string, principalId: string): void {
    const lastSeenMap = getAgentLastSeenMap(this.pool);
    const now = Date.now();
    const prev = lastSeenMap.get(principalId) ?? 0;
    if (now - prev < AGENT_LAST_SEEN_THROTTLE_MS) return;
    if (lastSeenMap.size >= AGENT_LAST_SEEN_MAX_KEYS) {
      const oldest = lastSeenMap.keys().next().value;
      if (oldest !== undefined) lastSeenMap.delete(oldest);
    }
    lastSeenMap.set(principalId, now);
    void withOrgTx(
      this.pool,
      orgId,
      async (client) => {
        await client.query(`UPDATE public.crm_agent_principals SET last_seen_at = now() WHERE id = $1`, [principalId]);
      },
      { isolated: true },
    ).catch(() => {});
  }

  async authenticateAgentToken(rawToken: string): Promise<
    | { ok: true; actor: ActorContext; principal: Record<string, unknown> }
    | { ok: false; code: 'INVALID_TOKEN' | 'AGENT_KILLED' | 'AGENT_PAUSED'; message: string }
  > {
    const orgId = parseAgentApiKeyOrg(rawToken);
    if (!orgId) {
      return { ok: false, code: 'INVALID_TOKEN', message: 'Malformed agent key' };
    }
    const candidateHash = sha256Hex(rawToken);

    // Always validate authoritative principal status, autonomy_rung, and allowed_tools_json
    // directly from PostgreSQL so revocations and kill-switch calls apply immediately across replicas.
    const res = await withOrgReadQuery<{
      id: string;
      org_id: string;
      slug: string;
      display_name: string;
      role: 'read_only' | 'rep' | 'admin';
      key_hash: string;
      autonomy_rung: 'shadow_mode' | 'human_approved' | 'bounded_autonomous';
      allowed_tools_json: string[];
      max_mutations_per_hour: number;
      max_auto_deal_cents: string | number;
      status: 'active' | 'paused' | 'killed';
      killed_reason: string | null;
    }>(
      this.pool,
      orgId,
      `SELECT id, org_id, slug, display_name, role, key_hash, autonomy_rung,
              allowed_tools_json, max_mutations_per_hour, max_auto_deal_cents, status, killed_reason
       FROM public.crm_agent_principals
       WHERE key_hash = $1`,
      [candidateHash],
    );
    const row = res.rows[0] ?? null;

    if (!row) {
      return { ok: false, code: 'INVALID_TOKEN', message: 'Unknown agent key' };
    }

    const a = Buffer.from(row.key_hash, 'utf8');
    const b = Buffer.from(candidateHash, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, code: 'INVALID_TOKEN', message: 'Invalid agent key' };
    }

    if (row.status === 'killed') {
      return {
        ok: false,
        code: 'AGENT_KILLED',
        message: `Agent principal '${row.slug}' is killed${row.killed_reason ? `: ${row.killed_reason}` : ''}`,
      };
    }

    if (row.status === 'paused') {
      return {
        ok: false,
        code: 'AGENT_PAUSED',
        message: `Agent principal '${row.slug}' is currently paused`,
      };
    }

    this.touchAgentLastSeenAsync(orgId, row.id);

    // Anything other than a valid list of exact names grants nothing.
    const storedTools = allowedToolsSchema.safeParse(row.allowed_tools_json);
    const allowedTools = storedTools.success ? storedTools.data : [];
    const actor: ActorContext = {
      orgId: row.org_id,
      actorId: `agent:${row.slug}`,
      actorKind: 'agent',
      sourceKind: 'agent',
      role: row.role,
      teamIds: [],
      agentPrincipal: {
        id: row.id,
        slug: row.slug,
        autonomyRung: row.autonomy_rung,
        allowedTools,
        maxMutationsPerHour: Number(row.max_mutations_per_hour ?? 120),
        maxAutoDealCents: Number(row.max_auto_deal_cents ?? 0),
      },
    };
    const principal = hydratePrincipalRow(row as unknown as Record<string, unknown>);

    return { ok: true, actor, principal };
  }
}
