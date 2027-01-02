import type { Hono } from 'hono';
import type { Pool } from 'pg';
import {
  confirmBuyerEffectMailSent,
  confirmOutboundMailIntentDelivered,
  confirmQuoteDeliverySent,
  CrmDomainError,
  getDeliveryHealthSnapshot,
  releaseOutboundMailIntentForRetry,
  releaseQuoteDeliveryForRetry,
  requeueBuyerEffectForImmediateRetry,
  resolveCadenceDispatchClaim,
  type ActorContext,
  type CrmBuyerEffectOutboxRepository,
} from '@archwayai/crm-db';
import { assessMailboxSyncHealth, resolveMailboxMaxSyncAgeMs } from '@archwayai/crm-mail';
import type { BuyerEffectDispatchOutcome, BuyerEffectDrainResult } from './buyer-effects.js';

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
};

const STEP_INDEX_RE = /^\d+$/;

export interface OpsHealthRouteDeps {
  pool: Pool;
  buyerEffectOutbox: CrmBuyerEffectOutboxRepository;
  drainBuyerEffectOutbox: (
    orgId: string,
    opts?: { forceDue?: boolean; limit?: number },
  ) => Promise<BuyerEffectDrainResult>;
  dispatchBuyerEffectByKey?: (orgId: string, effectKey: string) => Promise<BuyerEffectDispatchOutcome>;
  maxMailboxSyncStaleMs?: number;
}

function assertOpsAdminPrivilege(actor: ActorContext, actionDesc: string): void {
  if (actor.actorKind === 'agent' || actor.agentPrincipal) {
    throw new CrmDomainError(403, 'AGENT_ADMIN_FORBIDDEN', `Agents cannot ${actionDesc}`);
  }
  if (actor.role !== 'admin') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Only workspace admins can ${actionDesc}`);
  }
}

function parseOptionalPositiveIntQuery(raw: string | undefined, name: string, min: number, max: number): number | undefined {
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

export function registerOpsHealthRoutes(
  app: Hono<{ Variables: ApiVariables }>,
  deps: OpsHealthRouteDeps,
): void {
  app.get('/v1/ops/delivery-health', async (c) => {
    const actor = c.get('actor');
    assertOpsAdminPrivilege(actor, 'inspect delivery health');
    const staleClaimMs = parseOptionalPositiveIntQuery(
      c.req.query('stale_claim_ms'),
      'stale_claim_ms',
      1_000,
      86_400_000,
    );
    const limit = parseOptionalPositiveIntQuery(c.req.query('limit'), 'limit', 1, 200);
    const maxMailboxSyncStaleMs = resolveMailboxMaxSyncAgeMs({
      explicitMs: deps.maxMailboxSyncStaleMs,
      env: process.env,
    });

    const snapshot = await getDeliveryHealthSnapshot(deps.pool, actor, {
      staleClaimMs,
      limit,
      maxMailboxSyncStaleMs,
      assessMailboxSyncHealth,
    });
    return c.json({ ok: true, ...snapshot });
  });

  app.post('/v1/ops/delivery-health/cadence-dispatches/:runId/:stepIndex/resolve', async (c) => {
    const actor = c.get('actor');
    assertOpsAdminPrivilege(actor, 'perform delivery health recovery actions');

    const runId = c.req.param('runId').trim();
    const rawStepIndex = c.req.param('stepIndex').trim();
    if (!STEP_INDEX_RE.test(rawStepIndex)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'stepIndex must be a non-negative integer');
    }
    const stepIndex = Number(rawStepIndex);
    if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'stepIndex must be a non-negative integer');
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
    }
    const record = body as Record<string, unknown>;
    const action = record.action;
    if (
      action !== 'confirm_sent' &&
      action !== 'release_for_retry' &&
      action !== 'advance_acknowledged'
    ) {
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        "action must be 'confirm_sent', 'release_for_retry', or 'advance_acknowledged'",
      );
    }
    if (record.receipt_id !== undefined && record.receipt_id !== null && typeof record.receipt_id !== 'string') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'receipt_id must be a string');
    }
    if (record.note !== undefined && record.note !== null && typeof record.note !== 'string') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'note must be a string');
    }

    const result = await resolveCadenceDispatchClaim(deps.pool, actor, {
      runId,
      stepIndex,
      action,
      receiptId: typeof record.receipt_id === 'string' ? record.receipt_id : undefined,
      note: typeof record.note === 'string' ? record.note : undefined,
      actorId: actor.actorId,
    });
    return c.json({ ok: true, ...result });
  });

  app.post('/v1/ops/delivery-health/buyer-outbox/:effectKey/retry', async (c) => {
    const actor = c.get('actor');
    assertOpsAdminPrivilege(actor, 'perform delivery health recovery actions');

    const effectKey = c.req.param('effectKey').trim();
    if (!effectKey) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'effectKey is required');
    }

    const requeued = await requeueBuyerEffectForImmediateRetry(deps.pool, actor, {
      effectKey,
      actorId: actor.actorId,
    });

    if (requeued.alreadyCompleted) {
      return c.json({
        ok: true,
        already_completed: true,
        item: requeued.item,
        drained: null,
      });
    }

    let drained: BuyerEffectDrainResult | null = null;
    try {
      drained = await deps.drainBuyerEffectOutbox(actor.orgId);
      if (
        deps.dispatchBuyerEffectByKey &&
        !drained.results.some((r) => r.effectKey === effectKey)
      ) {
        const direct = await deps.dispatchBuyerEffectByKey(actor.orgId, effectKey);
        drained = {
          claimed: drained.claimed + 1,
          completed: drained.completed + (direct.status === 'completed' ? 1 : 0),
          retrying: drained.retrying + (direct.status === 'retrying' ? 1 : 0),
          deadLettered: drained.deadLettered + (direct.status === 'dead_letter' ? 1 : 0),
          results: [...drained.results, direct],
        };
      }
    } catch {
      drained = null;
    }

    const fresh = (await deps.buyerEffectOutbox.getByKey(actor.orgId, effectKey).catch(() => null)) ?? requeued.item;
    return c.json({
      ok: true,
      already_completed: false,
      item: fresh,
      drained,
    });
  });

  app.post('/v1/ops/delivery-health/buyer-outbox/:effectKey/confirm-sent', async (c) => {
    const actor = c.get('actor');
    assertOpsAdminPrivilege(actor, 'perform delivery health recovery actions');

    const effectKey = c.req.param('effectKey').trim();
    if (!effectKey) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'effectKey is required');
    }

    let body: Record<string, unknown> = {};
    const rawText = await c.req.text().catch(() => '');
    if (rawText.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
      }
      body = parsed as Record<string, unknown>;
    }
    if (
      body.provider_message_id !== undefined &&
      body.provider_message_id !== null &&
      typeof body.provider_message_id !== 'string'
    ) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'provider_message_id must be a string');
    }
    if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'note must be a string');
    }

    const confirmed = await confirmBuyerEffectMailSent(deps.pool, actor, {
      effectKey,
      actorId: actor.actorId,
      providerMessageId: typeof body.provider_message_id === 'string' ? body.provider_message_id : undefined,
      note: typeof body.note === 'string' ? body.note : undefined,
    });

    if (confirmed.alreadyCompleted) {
      return c.json({
        ok: true,
        already_completed: true,
        item: confirmed.item,
        drained: null,
      });
    }

    let drained: BuyerEffectDrainResult | null = null;
    try {
      drained = await deps.drainBuyerEffectOutbox(actor.orgId);
      if (
        deps.dispatchBuyerEffectByKey &&
        !drained.results.some((r) => r.effectKey === effectKey)
      ) {
        const direct = await deps.dispatchBuyerEffectByKey(actor.orgId, effectKey);
        drained = {
          claimed: drained.claimed + 1,
          completed: drained.completed + (direct.status === 'completed' ? 1 : 0),
          retrying: drained.retrying + (direct.status === 'retrying' ? 1 : 0),
          deadLettered: drained.deadLettered + (direct.status === 'dead_letter' ? 1 : 0),
          results: [...drained.results, direct],
        };
      }
    } catch {
      drained = null;
    }

    const fresh = (await deps.buyerEffectOutbox.getByKey(actor.orgId, effectKey).catch(() => null)) ?? confirmed.item;
    return c.json({
      ok: true,
      already_completed: false,
      item: fresh,
      drained,
    });
  });

  app.post('/v1/ops/delivery-health/quotes/:quoteId/confirm-sent', async (c) => {
    const actor = c.get('actor');
    assertOpsAdminPrivilege(actor, 'perform delivery health recovery actions');

    const quoteId = c.req.param('quoteId').trim();
    if (!quoteId) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'quoteId is required');
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
    }
    const record = body as Record<string, unknown>;
    if (
      record.provider_message_id !== undefined &&
      record.provider_message_id !== null &&
      typeof record.provider_message_id !== 'string'
    ) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'provider_message_id must be a string');
    }
    if (typeof record.reason !== 'string' || !record.reason.trim()) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'reason must be a non-empty string');
    }

    const result = await confirmQuoteDeliverySent(deps.pool, actor, {
      quoteId,
      providerMessageId:
        typeof record.provider_message_id === 'string' ? record.provider_message_id : undefined,
      reason: record.reason,
      actorId: actor.actorId,
    });
    return c.json({ ok: true, ...result });
  });

  app.post('/v1/ops/delivery-health/quotes/:quoteId/release-for-retry', async (c) => {
    const actor = c.get('actor');
    assertOpsAdminPrivilege(actor, 'perform delivery health recovery actions');

    const quoteId = c.req.param('quoteId').trim();
    if (!quoteId) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'quoteId is required');
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
    }
    const record = body as Record<string, unknown>;
    if (typeof record.reason !== 'string' || !record.reason.trim()) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'reason must be a non-empty string');
    }

    const result = await releaseQuoteDeliveryForRetry(deps.pool, actor, {
      quoteId,
      reason: record.reason,
      actorId: actor.actorId,
    });
    return c.json({ ok: true, ...result });
  });

  app.post('/v1/ops/delivery-health/outbound-mail/:intentKey/confirm-sent', async (c) => {
    const actor = c.get('actor');
    assertOpsAdminPrivilege(actor, 'perform delivery health recovery actions');

    const intentKey = c.req.param('intentKey').trim();
    if (!intentKey) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'intentKey is required');
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
    }
    const record = body as Record<string, unknown>;
    if (
      record.provider_message_id !== undefined &&
      record.provider_message_id !== null &&
      typeof record.provider_message_id !== 'string'
    ) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'provider_message_id must be a string');
    }
    if (typeof record.reason !== 'string' || !record.reason.trim()) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'reason must be a non-empty string');
    }

    const result = await confirmOutboundMailIntentDelivered(
      { pool: deps.pool, orgId: actor.orgId },
      {
        intentKey,
        providerMessageId:
          typeof record.provider_message_id === 'string' ? record.provider_message_id : undefined,
        reason: record.reason,
        actorId: actor.actorId,
        sourceKind: actor.sourceKind,
        actorKind: actor.actorKind,
      },
    );
    return c.json({ ok: true, ...result });
  });

  app.post('/v1/ops/delivery-health/outbound-mail/:intentKey/release-for-retry', async (c) => {
    const actor = c.get('actor');
    assertOpsAdminPrivilege(actor, 'perform delivery health recovery actions');

    const intentKey = c.req.param('intentKey').trim();
    if (!intentKey) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'intentKey is required');
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
    }
    const record = body as Record<string, unknown>;
    if (typeof record.reason !== 'string' || !record.reason.trim()) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'reason must be a non-empty string');
    }

    const result = await releaseOutboundMailIntentForRetry(
      { pool: deps.pool, orgId: actor.orgId },
      {
        intentKey,
        reason: record.reason,
        actorId: actor.actorId,
        sourceKind: actor.sourceKind,
        actorKind: actor.actorKind,
      },
    );
    return c.json({ ok: true, ...result });
  });
}
