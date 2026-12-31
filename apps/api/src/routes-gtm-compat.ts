import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import {
  apolloProspectSearchRequestSchema,
  assertObjectAccess,
  commercePaymentWebhookSchema,
  type EffectiveRolePolicy,
} from '@archwayai/crm-contracts';
import {
  CrmDomainError,
  verifySignedWebhookSignature,
  type ActorContext,
  type CrmPhase4Repository,
  type CrmRevenueRepository,
  type CrmV24Repository,
} from '@archwayai/crm-db';
import {
  resolveApolloApiKeyFromPolicy,
  searchApolloProspects,
  type ApolloProspectItem,
  type CrmWorkerDeps,
} from '@archwayai/crm-workers';

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
};

type JsonObj = Record<string, unknown>;

function isObj(value: unknown): value is JsonObj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

function nonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function nonNegativeInt(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.round(raw);
  return undefined;
}

/**
 * Verifies a native Stripe `Stripe-Signature: t=<sec>,v1=<hex>[,v1=<hex>...]` header
 * using HMAC-SHA256 over `${t}.${rawBody}`, a 5-minute replay window, and `timingSafeEqual`.
 */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  opts: { maxAgeSec?: number; nowSec?: number } = {},
): { ok: true; timestampSec: number } | { ok: false; reason: string } {
  if (!secret || secret.length < 16) {
    return { ok: false, reason: 'Stripe webhook secret is not configured' };
  }
  if (!signatureHeader) {
    return { ok: false, reason: 'Missing Stripe-Signature header' };
  }
  let tRaw: string | undefined;
  const v1Sigs: string[] = [];
  for (const segment of signatureHeader.split(',')) {
    const eq = segment.indexOf('=');
    if (eq <= 0) continue;
    const key = segment.slice(0, eq).trim();
    const val = segment.slice(eq + 1).trim();
    if (key === 't' && !tRaw) tRaw = val;
    else if (key === 'v1' && val) v1Sigs.push(val);
  }
  if (!tRaw || !/^\d+$/.test(tRaw) || v1Sigs.length === 0) {
    return { ok: false, reason: 'Malformed Stripe-Signature header' };
  }
  const ts = Number(tRaw);
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAgeSec = opts.maxAgeSec ?? 300;
  if (Math.abs(nowSec - ts) > maxAgeSec) {
    return { ok: false, reason: 'Stripe webhook signature timestamp outside replay window' };
  }
  const expected = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const valid = v1Sigs.some((sig) => {
    if (!/^[0-9a-f]{64}$/i.test(sig)) return false;
    const candidateBuf = Buffer.from(sig.toLowerCase(), 'utf8');
    return candidateBuf.length === expectedBuf.length && timingSafeEqual(expectedBuf, candidateBuf);
  });
  if (!valid) {
    return { ok: false, reason: 'Invalid Stripe webhook HMAC signature' };
  }
  return { ok: true, timestampSec: ts };
}

function readStripeMetadataField(obj: JsonObj, field: string): string | undefined {
  const candidates: unknown[] = [obj.metadata];
  if (isObj(obj.subscription_details)) candidates.push(obj.subscription_details.metadata);
  if (isObj(obj.parent) && isObj(obj.parent.subscription_details)) {
    candidates.push(obj.parent.subscription_details.metadata);
  }
  for (const meta of candidates) {
    if (!isObj(meta)) continue;
    const val = nonEmptyString(meta[field]);
    if (val) return val;
  }
  return undefined;
}

function extractStripePaymentRef(obj: JsonObj, fallbackId?: string): string | undefined {
  const pi = obj.payment_intent;
  if (typeof pi === 'string' && pi.trim()) return pi.trim();
  if (isObj(pi) && typeof pi.id === 'string' && pi.id.trim()) return pi.id.trim();
  return nonEmptyString(obj.id) ?? fallbackId;
}

export type NormalizedStripeEventResult =
  | { handled: true; payload: ReturnType<typeof commercePaymentWebhookSchema.parse> }
  | { handled: false; reason: string; eventType: string };

export function normalizeStripeWebhookEvent(rawEvent: unknown): NormalizedStripeEventResult {
  if (!isObj(rawEvent) || typeof rawEvent.type !== 'string') {
    throw new CrmDomainError(400, 'INVALID_STRIPE_EVENT', 'Stripe webhook payload must include an event type');
  }
  const eventType = rawEvent.type.trim();
  const dataObj = isObj(rawEvent.data) && isObj(rawEvent.data.object) ? rawEvent.data.object : null;
  if (!dataObj) {
    throw new CrmDomainError(400, 'INVALID_STRIPE_EVENT', 'Stripe webhook payload missing data.object');
  }

  let mappedEventType: 'payment_succeeded' | 'payment_failed' | 'payment_refunded' | null = null;
  let amountCents: number | undefined;
  let receiptUrl: string | undefined;

  if (eventType === 'checkout.session.completed') {
    const paymentStatus = nonEmptyString(dataObj.payment_status);
    if (paymentStatus && paymentStatus !== 'paid' && paymentStatus !== 'no_payment_required') {
      return { handled: false, reason: `checkout_session_${paymentStatus}`, eventType };
    }
    mappedEventType = 'payment_succeeded';
    amountCents = nonNegativeInt(dataObj.amount_total) ?? nonNegativeInt(dataObj.amount_subtotal);
  } else if (eventType === 'invoice.paid') {
    mappedEventType = 'payment_succeeded';
    amountCents = nonNegativeInt(dataObj.amount_paid) ?? nonNegativeInt(dataObj.total);
    receiptUrl = safeHttpsUrl(dataObj.hosted_invoice_url);
  } else if (eventType === 'payment_intent.succeeded') {
    mappedEventType = 'payment_succeeded';
    amountCents = nonNegativeInt(dataObj.amount_received) ?? nonNegativeInt(dataObj.amount);
  } else if (eventType === 'payment_intent.payment_failed') {
    mappedEventType = 'payment_failed';
    amountCents = nonNegativeInt(dataObj.amount) ?? 0;
  } else if (eventType === 'charge.refunded') {
    mappedEventType = 'payment_refunded';
    amountCents = nonNegativeInt(dataObj.amount_refunded) ?? nonNegativeInt(dataObj.amount) ?? 0;
    receiptUrl = safeHttpsUrl(dataObj.receipt_url);
  } else {
    return { handled: false, reason: 'ignored_event_type', eventType };
  }

  const orgId = readStripeMetadataField(dataObj, 'org_id');
  const quoteId = readStripeMetadataField(dataObj, 'quote_id');
  if (!orgId || !quoteId) {
    throw new CrmDomainError(
      422,
      'MISSING_STRIPE_METADATA',
      `Stripe '${eventType}' event metadata must include org_id and quote_id`,
    );
  }

  const paymentRef = extractStripePaymentRef(dataObj, nonEmptyString(rawEvent.id));
  const currency = (nonEmptyString(dataObj.currency) ?? 'USD').toUpperCase();
  const payload = commercePaymentWebhookSchema.parse({
    org_id: orgId,
    quote_id: quoteId,
    event_type: mappedEventType,
    provider: 'stripe',
    payment_reference: paymentRef ?? `stripe_${eventType}`,
    amount_cents: amountCents ?? 0,
    currency,
    ...(receiptUrl ? { receipt_url: receiptUrl } : {}),
  });

  return { handled: true, payload };
}

export interface CommerceWebhookDeps {
  revenue: CrmRevenueRepository;
  emitEvent: (orgId: string, eventType: string, payload: Record<string, unknown>) => Promise<void>;
  commerceWebhookSecret: string;
  stripeWebhookSecret: string;
}

export async function handleCommercePaymentWebhook(
  c: Context<{ Variables: ApiVariables }>,
  deps: CommerceWebhookDeps,
) {
  const rawBody = await c.req.text();
  const stripeSig = c.req.header('stripe-signature');
  const archwaySig = c.req.header('x-archway-signature');

  let parsed: ReturnType<typeof commercePaymentWebhookSchema.parse>;
  if (stripeSig) {
    const sigCheck = verifyStripeWebhookSignature(rawBody, stripeSig, deps.stripeWebhookSecret);
    if (!sigCheck.ok) {
      return c.json(
        { ok: false, error: { code: 'INVALID_WEBHOOK_SIGNATURE', message: sigCheck.reason } },
        401,
      );
    }
    let bodyJson: unknown;
    try {
      bodyJson = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: { code: 'INVALID_JSON', message: 'Malformed JSON body' } }, 400);
    }
    const normalized = normalizeStripeWebhookEvent(bodyJson);
    if (!normalized.handled) {
      return c.json({ ok: true, ignored: true, reason: normalized.reason, event_type: normalized.eventType });
    }
    parsed = normalized.payload;
  } else {
    const sigCheck = verifySignedWebhookSignature(rawBody, archwaySig, deps.commerceWebhookSecret);
    if (!sigCheck.ok) {
      return c.json(
        { ok: false, error: { code: 'INVALID_WEBHOOK_SIGNATURE', message: sigCheck.reason } },
        401,
      );
    }
    let bodyJson: unknown;
    try {
      bodyJson = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: { code: 'INVALID_JSON', message: 'Malformed JSON body' } }, 400);
    }
    parsed = commercePaymentWebhookSchema.parse(bodyJson);
  }

  const out = await deps.revenue.confirmQuotePaymentSettlement(parsed.org_id, parsed);
  if (!out.alreadySettled && out.paymentStatus === 'paid') {
    await deps.emitEvent(parsed.org_id, 'crm_quote_paid', {
      quote_id: String(out.quote.id),
      deal_id: out.dealId,
      provider: parsed.provider,
      payment_status: out.paymentStatus,
      payment_reference: out.paymentReference,
      amount_cents: Number(out.quote.total_cents),
      currency: String(out.quote.currency),
      occurred_at: new Date().toISOString(),
    });
  }
  return c.json({ ok: true, ...out });
}

function csvCell(value: string | number | null | undefined): string {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function prospectsToMigrationCsvs(prospects: ApolloProspectItem[]): {
  companiesCsv?: string;
  peopleCsv?: string;
} {
  const companyLines: string[] = ['name,domain,industry,employee_band,employee_count,linkedin_url,logo_url'];
  const personLines: string[] = ['apollo_id,first_name,last_name,email,title,company_name,company_domain,linkedin_url,phone,hq_region'];

  for (const p of prospects) {
    if (p.company && (p.company.name || p.company.domain)) {
      companyLines.push(
        [
          p.company.name ?? p.company.domain ?? '',
          p.company.domain ?? '',
          p.company.industry ?? '',
          p.company.employee_band ?? '',
          p.company.employee_count ?? '',
          p.company.linkedin_url ?? '',
          p.company.logo_url ?? '',
        ]
          .map(csvCell)
          .join(','),
      );
    }
    if (p.email) {
      personLines.push(
        [
          p.apollo_id ?? '',
          p.first_name ?? '',
          p.last_name ?? '',
          p.email,
          p.title ?? '',
          p.company?.name ?? '',
          p.company?.domain ?? '',
          p.linkedin_url ?? '',
          p.phone ?? '',
          p.hq_region ?? '',
        ]
          .map(csvCell)
          .join(','),
      );
    }
  }

  return {
    companiesCsv: companyLines.length > 1 ? companyLines.join('\n') : undefined,
    peopleCsv: personLines.length > 1 ? personLines.join('\n') : undefined,
  };
}

export interface GtmCompatRouteDeps {
  v24: CrmV24Repository;
  phase4: CrmPhase4Repository;
  workerDeps: CrmWorkerDeps;
  resolveActorPolicy: (actor: ActorContext) => Promise<EffectiveRolePolicy>;
  enrichmentFetch?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export function registerGtmCompatRoutes(
  app: Hono<{ Variables: ApiVariables }>,
  deps: GtmCompatRouteDeps,
): void {
  app.post('/v1/enrichment/apollo/search', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run Apollo prospect searches');
    }
    const parsed = apolloProspectSearchRequestSchema.parse(await c.req.json().catch(() => ({})));
    if (parsed.import_to_crm) {
      if (actor.actorKind === 'agent' || actor.agentPrincipal) {
        throw new CrmDomainError(
          403,
          'AGENT_SCOPED_TO_MCP',
          'Agents cannot import Apollo prospects over REST; execute mutations through /v1/mcp',
        );
      }
      const rbacPolicy = await deps.resolveActorPolicy(actor);
      assertObjectAccess(rbacPolicy, 'company', 'create');
      assertObjectAccess(rbacPolicy, 'person', 'create');
    }

    const policy = await deps.v24.getEnrichmentPolicy(actor);
    const apiKey = await resolveApolloApiKeyFromPolicy(policy, {
      env: deps.env,
      resolveConnectToken: deps.workerDeps.resolveConnectToken,
      orgId: actor.orgId,
    });
    if (!apiKey) {
      throw new CrmDomainError(
        422,
        'APOLLO_NOT_CONFIGURED',
        'Apollo is not enabled or configured for this org. Enable providers_config.apollo.enabled=true with a credential_ref (env:CRM_ENRICH_* or connect:*) in Enrichment Policy.',
      );
    }

    const result = await searchApolloProspects({
      apiKey,
      query: parsed,
      fetchImpl: deps.enrichmentFetch,
    });

    let imported: { companies: number; people: number } | undefined;
    if (parsed.import_to_crm && result.prospects.length > 0) {
      const csvs = prospectsToMigrationCsvs(result.prospects);
      if (csvs.companiesCsv || csvs.peopleCsv) {
        const mig = await deps.phase4.executeIncumbentMigration(actor, {
          source: 'apollo',
          companiesCsv: csvs.companiesCsv,
          peopleCsv: csvs.peopleCsv,
        });
        imported = { companies: mig.imported.companies, people: mig.imported.people };
      } else {
        imported = { companies: 0, people: 0 };
      }
    }

    return c.json({
      ok: true,
      prospects: result.prospects,
      pagination: result.pagination,
      ...(imported ? { imported } : {}),
    });
  });
}
