import type { Context, Hono } from 'hono';
import type { Pool } from 'pg';
import {
  assertObjectAccess,
  createSubscriptionRequestSchema,
  createSubscriptionRevisionRequestSchema,
  filterAndMaskRevenueReport,
  getObjectRule,
  isValidIsoCurrency,
  RbacDeniedError,
  subscriptionStatusSchema,
  type EffectiveRolePolicy,
  type SubscriptionStatus,
} from '@archwayai/crm-contracts';
import {
  assertSubscriptionAccessible,
  assertSubscriptionCreateTargetAccessible,
  createSubscription,
  CrmDomainError,
  currentFiscalQuarter,
  fiscalQuarterRange,
  getCanonicalSaasMetrics,
  getSubscriptionWithRevisions,
  listSubscriptions,
  recordSubscriptionRevision,
  type ActorContext,
  type SubscriptionRbacScope,
} from '@archwayai/crm-db';
import { buildWarrantBinding, type ActionLedgerPort } from '@archwayai/crm-mcp';

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
};

type ApiContext = Context<{ Variables: ApiVariables }>;

export interface SubscriptionRoutesDeps {
  pool: Pool;
  ledger?: ActionLedgerPort;
  resolveActorPolicy: (actor: ActorContext) => Promise<EffectiveRolePolicy>;
  emitEvent?: (orgId: string, eventType: string, payload: Record<string, unknown>) => Promise<void>;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isAgentActor(actor: ActorContext): boolean {
  return actor.actorKind === 'agent' || Boolean(actor.agentPrincipal);
}

function buildSubscriptionRbacScope(
  actor: ActorContext,
  policy: EffectiveRolePolicy,
): SubscriptionRbacScope {
  return {
    dealRowScope: getObjectRule(policy, 'deal').row_scope,
    companyRowScope: getObjectRule(policy, 'company').row_scope,
    actorId: actor.actorId,
    teamMemberIds: actor.teamIds ?? [],
  };
}

function parseOptionalIntQuery(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `${name} must be an integer between ${min} and ${max}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseOptionalIsoDateQuery(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!ISO_DATE_RE.test(trimmed)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `${name} must be a YYYY-MM-DD date`);
  }
  return trimmed;
}

function parseOptionalCurrencyQuery(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const upper = raw.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(upper) || !isValidIsoCurrency(upper)) {
    throw new CrmDomainError(422, 'INVALID_CURRENCY', `Invalid ISO-4217 currency '${raw}'`);
  }
  return upper;
}

async function readJsonBody(c: ApiContext): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
  }
  return raw as Record<string, unknown>;
}

export function registerSubscriptionRoutes(
  app: Hono<{ Variables: ApiVariables }>,
  deps: SubscriptionRoutesDeps,
): void {
  const { pool, ledger, resolveActorPolicy, emitEvent } = deps;

  app.get('/v1/subscriptions', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    assertObjectAccess(policy, 'company', 'read');
    const rbacScope = buildSubscriptionRbacScope(actor, policy);

    const qCompanyId = c.req.query('company_id');
    const qStatus = c.req.query('status');
    const qCurrency = c.req.query('currency');
    const qRenewingWithinDays = c.req.query('renewing_within_days');
    const qLimit = c.req.query('limit');
    const qCursor = c.req.query('cursor');

    const rawCompanyId = qCompanyId?.trim() || undefined;
    if (rawCompanyId && !UUID_RE.test(rawCompanyId)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'company_id must be a valid UUID');
    }

    const rawStatus = qStatus?.trim() || undefined;
    let status: SubscriptionStatus | undefined;
    if (rawStatus) {
      const parsedStatus = subscriptionStatusSchema.safeParse(rawStatus);
      if (!parsedStatus.success) {
        throw new CrmDomainError(
          422,
          'INVALID_REQUEST',
          `Invalid status '${rawStatus}'; expected active, paused, churned, or pending`,
        );
      }
      status = parsedStatus.data;
    }

    const currency = parseOptionalCurrencyQuery(qCurrency);
    const renewingWithinDays = parseOptionalIntQuery(
      qRenewingWithinDays,
      'renewing_within_days',
      0,
      3650,
    );
    const limit = parseOptionalIntQuery(qLimit, 'limit', 1, 200);
    const cursor = qCursor?.trim() || undefined;

    const result = await listSubscriptions(pool, actor, {
      companyId: rawCompanyId,
      status,
      currency,
      renewingWithinDays,
      limit,
      cursor,
      rbacScope,
    });
    return c.json({ ok: true, ...result });
  });

  app.get('/v1/subscriptions/:id', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    assertObjectAccess(policy, 'company', 'read');
    const rbacScope = buildSubscriptionRbacScope(actor, policy);

    const id = c.req.param('id').trim();
    const result = await getSubscriptionWithRevisions(pool, actor, id, { rbacScope });
    return c.json({ ok: true, ...result });
  });

  app.post('/v1/subscriptions', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create subscriptions');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'create');
    assertObjectAccess(policy, 'company', 'read');
    const rbacScope = buildSubscriptionRbacScope(actor, policy);

    const rawBody = await readJsonBody(c);
    const bodyWarrantToken =
      typeof rawBody.warrant_token === 'string' && rawBody.warrant_token.trim()
        ? rawBody.warrant_token.trim()
        : undefined;
    const { warrant_token: _ignoredWarrant, ...createPayload } = rawBody;

    const parsed = createSubscriptionRequestSchema.safeParse(createPayload);
    if (!parsed.success) {
      throw new CrmDomainError(
        422,
        'VALIDATION_ERROR',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      );
    }

    const { effectiveOwnerId } = await assertSubscriptionCreateTargetAccessible(
      pool,
      actor,
      parsed.data.company_id,
      parsed.data.origin_deal_id,
      parsed.data.owner_id,
      rbacScope,
    );

    const headerWarrant = c.req.header('x-archway-warrant')?.trim() || undefined;
    const warrantToken = bodyWarrantToken ?? headerWarrant;
    let verifiedWarrant: { actionId: string; warrantToken: string } | null = null;

    if (isAgentActor(actor)) {
      if (!warrantToken) {
        throw new CrmDomainError(
          403,
          'WARRANT_REQUIRED',
          'Agent-triggered subscription creation requires a pre-verified Action Ledger war_v1 warrant',
          {
            action: 'crm.create_subscription',
            target: `company:${parsed.data.company_id}`,
            requires_warrant: true,
          },
        );
      }
      if (!warrantToken.startsWith('war_v1')) {
        throw new CrmDomainError(
          403,
          'INVALID_WARRANT',
          'Subscription creation warrant must be a valid war_v1 token',
          { action: 'crm.create_subscription', target: `company:${parsed.data.company_id}` },
        );
      }
      if (!ledger) {
        throw new CrmDomainError(
          403,
          'ACTION_LEDGER_UNCONFIGURED',
          'Archway Action Ledger must be configured to verify subscription creation warrants',
          { action: 'crm.create_subscription', target: `company:${parsed.data.company_id}` },
        );
      }

      const binding = buildWarrantBinding({
        action: 'crm.create_subscription',
        target: `company:${parsed.data.company_id}`,
        subject: `org:${actor.orgId}`,
        input: {
          company_id: parsed.data.company_id,
          plan_name: parsed.data.plan_name,
          currency: parsed.data.currency,
          billing_interval: parsed.data.billing_interval,
          current_arr_cents: parsed.data.current_arr_cents,
          current_mrr_cents: parsed.data.current_mrr_cents,
          started_on: parsed.data.started_on,
          current_term_start: parsed.data.current_term_start,
          current_term_end: parsed.data.current_term_end,
          ...(parsed.data.external_contract_key
            ? { external_contract_key: parsed.data.external_contract_key }
            : {}),
        },
      });

      const verified = await ledger.verifyWarrant(warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid || !verified.actionId) {
        throw new CrmDomainError(
          403,
          'INVALID_WARRANT',
          verified.reason ?? 'Subscription creation warrant verification failed',
          {
            action: binding.action,
            target: binding.target,
            reason: verified.reason ?? 'invalid_warrant',
          },
        );
      }
      verifiedWarrant = { actionId: verified.actionId, warrantToken };
    }

    try {
      const result = await createSubscription(
        pool,
        actor,
        { ...parsed.data, owner_id: effectiveOwnerId },
        { warrantActionId: verifiedWarrant?.actionId ?? null, rbacScope },
      );

      if (verifiedWarrant && ledger) {
        await ledger.complete(
          verifiedWarrant.actionId,
          verifiedWarrant.warrantToken,
          'succeeded',
          result.subscription.id,
        );
      }

      if (!result.alreadyExisted) {
        await emitEvent?.(actor.orgId, 'crm_subscription_created', {
          subscription_id: result.subscription.id,
          company_id: result.subscription.company_id,
          currency: result.subscription.currency,
          current_arr_cents: result.subscription.current_arr_cents,
          occurred_at: result.subscription.created_at,
        }).catch(() => {});
      }

      return c.json({ ok: true, subscription: result.subscription, revision: result.revision }, 201);
    } catch (err) {
      if (verifiedWarrant && ledger) {
        await ledger
          .complete(verifiedWarrant.actionId, verifiedWarrant.warrantToken, 'failed')
          .catch(() => {});
      }
      throw err;
    }
  });

  app.post('/v1/subscriptions/:id/revisions', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot record subscription revisions');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'update');
    assertObjectAccess(policy, 'company', 'read');
    const rbacScope = buildSubscriptionRbacScope(actor, policy);

    const subscriptionId = c.req.param('id').trim();
    const rawBody = await readJsonBody(c);
    const bodyWarrantToken =
      typeof rawBody.warrant_token === 'string' && rawBody.warrant_token.trim()
        ? rawBody.warrant_token.trim()
        : undefined;
    const { warrant_token: _ignoredWarrant, ...revisionPayload } = rawBody;

    const parsed = createSubscriptionRevisionRequestSchema.safeParse(revisionPayload);
    if (!parsed.success) {
      throw new CrmDomainError(
        422,
        'VALIDATION_ERROR',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      );
    }
    if (parsed.data.effective_to !== undefined && parsed.data.effective_to !== null) {
      throw new CrmDomainError(
        422,
        'VALIDATION_ERROR',
        'effective_to is system-managed and closed automatically by subsequent revisions; record a churn revision to terminate a subscription',
      );
    }

    await assertSubscriptionAccessible(pool, actor, subscriptionId, rbacScope);

    const headerWarrant = c.req.header('x-archway-warrant')?.trim() || undefined;
    const warrantToken = bodyWarrantToken ?? headerWarrant;
    let verifiedWarrant: { actionId: string; warrantToken: string } | null = null;

    if (isAgentActor(actor)) {
      if (!warrantToken) {
        throw new CrmDomainError(
          403,
          'WARRANT_REQUIRED',
          'Agent-triggered subscription revisions require a pre-verified Action Ledger war_v1 warrant',
          {
            action: 'crm.record_subscription_revision',
            target: `subscription:${subscriptionId}`,
            requires_warrant: true,
          },
        );
      }
      if (!warrantToken.startsWith('war_v1')) {
        throw new CrmDomainError(
          403,
          'INVALID_WARRANT',
          'Subscription revision warrant must be a valid war_v1 token',
          { action: 'crm.record_subscription_revision', target: `subscription:${subscriptionId}` },
        );
      }
      if (!ledger) {
        throw new CrmDomainError(
          403,
          'ACTION_LEDGER_UNCONFIGURED',
          'Archway Action Ledger must be configured to verify subscription revision warrants',
          { action: 'crm.record_subscription_revision', target: `subscription:${subscriptionId}` },
        );
      }

      const binding = buildWarrantBinding({
        action: 'crm.record_subscription_revision',
        target: `subscription:${subscriptionId}`,
        subject: `org:${actor.orgId}`,
        input: {
          subscription_id: subscriptionId,
          event_type: parsed.data.event_type,
          effective_from: parsed.data.effective_from,
          currency: parsed.data.currency,
          new_arr_cents: parsed.data.new_arr_cents,
          new_mrr_cents: parsed.data.new_mrr_cents,
        },
      });

      const verified = await ledger.verifyWarrant(warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid || !verified.actionId) {
        throw new CrmDomainError(
          403,
          'INVALID_WARRANT',
          verified.reason ?? 'Subscription revision warrant verification failed',
          {
            action: binding.action,
            target: binding.target,
            reason: verified.reason ?? 'invalid_warrant',
          },
        );
      }
      verifiedWarrant = { actionId: verified.actionId, warrantToken };
    }

    try {
      const result = await recordSubscriptionRevision(pool, actor, subscriptionId, parsed.data, {
        warrantActionId: verifiedWarrant?.actionId ?? null,
        rbacScope,
      });

      if (verifiedWarrant && ledger) {
        await ledger.complete(
          verifiedWarrant.actionId,
          verifiedWarrant.warrantToken,
          'succeeded',
          result.revision.id,
        );
      }

      if (!result.alreadyExisted) {
        await emitEvent?.(actor.orgId, 'crm_subscription_revision_recorded', {
          subscription_id: result.subscription.id,
          revision_id: result.revision.id,
          event_type: result.revision.event_type,
          delta_arr_cents: result.revision.delta_arr_cents,
          currency: result.revision.currency,
          occurred_at: result.revision.created_at,
        }).catch(() => {});
      }

      return c.json({ ok: true, subscription: result.subscription, revision: result.revision }, 201);
    } catch (err) {
      if (verifiedWarrant && ledger) {
        await ledger
          .complete(verifiedWarrant.actionId, verifiedWarrant.warrantToken, 'failed')
          .catch(() => {});
      }
      throw err;
    }
  });

  app.get('/v1/analytics/saas-metrics', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    assertObjectAccess(policy, 'company', 'read');
    if (
      getObjectRule(policy, 'deal').row_scope !== 'all' ||
      getObjectRule(policy, 'company').row_scope !== 'all'
    ) {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide SaaS metrics analytics',
      );
    }

    const defaultRange = fiscalQuarterRange(currentFiscalQuarter());
    const todayUtc = new Date().toISOString().slice(0, 10);

    const qStartDate = c.req.query('start_date');
    const qEndDate = c.req.query('end_date');
    const qCohortGrain = c.req.query('cohort_grain');
    const qCurrency = c.req.query('currency');

    const startDate = parseOptionalIsoDateQuery(qStartDate, 'start_date') ?? defaultRange.start;
    const endDate = parseOptionalIsoDateQuery(qEndDate, 'end_date') ?? todayUtc;
    const rawGrain = qCohortGrain?.trim().toLowerCase() || 'quarter';
    if (rawGrain !== 'month' && rawGrain !== 'quarter') {
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        "cohort_grain must be 'month' or 'quarter'",
      );
    }
    const targetCurrency = parseOptionalCurrencyQuery(qCurrency);

    const metricsRaw = await getCanonicalSaasMetrics(pool, actor, {
      startDate,
      endDate,
      cohortGrain: rawGrain,
      targetCurrency: targetCurrency ?? null,
    });
    const filtered = filterAndMaskRevenueReport(
      { metrics: metricsRaw } as unknown as Record<string, unknown>,
      policy,
    ) as { metrics: unknown; redacted_fields?: string[] };
    return c.json({
      ok: true,
      metrics: filtered.metrics,
      ...(filtered.redacted_fields ? { redacted_fields: filtered.redacted_fields } : {}),
    });
  });
}
