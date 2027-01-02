import type { Context, Hono } from 'hono';
import type { Pool } from 'pg';
import {
  applyReadFieldMask,
  assertObjectAccess,
  getObjectRule,
  matchesRowScope,
  patchListEntryValuesRequestSchema,
  undoRecordMergeRequestSchema,
  updateListSchemaRequestSchema,
  type EffectiveRolePolicy,
  type MergeSnapshotStatus,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  CrmDomainError,
  getHydratedListEntries,
  getListWithSchema,
  getMergeSnapshotById,
  listMergeSnapshots,
  patchListEntryValues,
  undoRecordMerge,
  updateListSchema,
  type ActorContext,
  type CrmRepository,
  type HydratedListEntry,
} from '@archwayai/crm-db';
import { buildWarrantBinding, type ActionLedgerPort } from '@archwayai/crm-mcp';
import type { EventEmitterPort } from './events.js';

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
};

type ApiContext = Context<{ Variables: ApiVariables }>;

export interface ListsAndMergesRoutesDeps {
  pool: Pool;
  repo: CrmRepository;
  events: EventEmitterPort;
  ledger?: ActionLedgerPort;
  isLocalLedger?: boolean;
  resolveActorPolicy: (actor: ActorContext) => Promise<EffectiveRolePolicy>;
}

interface VerifiedWarrant {
  actionId: string;
  warrantToken: string;
}

type WarrantGateOutcome =
  | { allowed: true; warrant: VerifiedWarrant }
  | { allowed: false; response: Response };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z][a-z0-9_]{1,62}$/;

const ENTRY_ENVELOPE_KEYS = [
  'entry_id',
  'record_id',
  'entry_values_json',
  'added_by',
  'added_at',
  'updated_at',
  'score',
  'tier',
  'touch_count',
  'last_inbound_at',
  'last_outbound_at',
  'response_rate_bps',
  'relationship_score',
  'relationship_tier',
] as const;

function isAgentActor(actor: ActorContext): boolean {
  return actor.actorKind === 'agent' || Boolean(actor.agentPrincipal);
}

function extractWarrantToken(
  bodyToken: string | undefined,
  headerToken: string | undefined,
): string | undefined {
  const raw = bodyToken ?? headerToken;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function assertUuidParam(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid ${label} UUID '${raw}'`);
  }
  return trimmed;
}

async function readJsonObject(
  c: ApiContext,
  opts: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) {
    if (opts.allowEmpty) return {};
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function maskHydratedListEntry(
  entry: HydratedListEntry,
  policy: EffectiveRolePolicy,
  targetObjectSlug: string,
): Record<string, unknown> {
  const masked = applyReadFieldMask(entry, policy, targetObjectSlug);
  for (const key of ENTRY_ENVELOPE_KEYS) {
    if (key in entry) {
      masked[key] = entry[key];
    }
  }
  return masked;
}

function buildMergeUndoWarrantIdempotencyKey(
  orgId: string,
  target: string,
  input: Record<string, unknown>,
): string {
  const digest = sha256Hex(JSON.stringify({ orgId, action: 'crm.record.merge_undo', target, input })).slice(0, 24);
  return `crm_w12c_merge_undo_${digest}`;
}

export function registerListsAndMergesRoutes(
  app: Hono<{ Variables: ApiVariables }>,
  deps: ListsAndMergesRoutesDeps,
): void {
  const { pool, repo, events, ledger, isLocalLedger, resolveActorPolicy } = deps;

  const enforceMergeUndoAgentWarrant = async (
    c: ApiContext,
    actor: ActorContext,
    spec: {
      mergeId: string;
      warrantToken: string | undefined;
      input: Record<string, unknown>;
      details: Record<string, unknown>;
    },
  ): Promise<WarrantGateOutcome> => {
    const action = 'crm.record.merge_undo';
    const target = `merge:${spec.mergeId}`;
    const binding = buildWarrantBinding({
      action,
      target,
      subject: `org:${actor.orgId}`,
      input: spec.input,
    });
    const message = `Agent undo of record merge '${spec.mergeId}' requires a pre-verified Action Ledger war_v1 warrant`;

    if (spec.warrantToken) {
      if (!spec.warrantToken.startsWith('war_v1')) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', 'Merge undo warrant must be a valid war_v1 token', {
          ...spec.details,
          action,
        });
      }
      if (!ledger) {
        throw new CrmDomainError(
          403,
          'APPROVAL_REQUIRED',
          'Archway Action Ledger must be configured to verify approval warrants for agent merge undo',
          { ...spec.details, action, ledger_configured: false, requires_warrant: true },
        );
      }
      const verified = await ledger.verifyWarrant(spec.warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid || !verified.actionId) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? message, {
          ...spec.details,
          action,
          reason: verified.reason ?? 'invalid_warrant',
        });
      }
      return {
        allowed: true,
        warrant: { actionId: verified.actionId, warrantToken: spec.warrantToken },
      };
    }

    if (!ledger) {
      throw new CrmDomainError(403, 'APPROVAL_REQUIRED', message, {
        ...spec.details,
        action,
        ledger_configured: false,
        requires_warrant: true,
      });
    }

    const proposal = await ledger.propose({
      action: binding.action,
      target: binding.target,
      subject: binding.subject,
      input: binding.input,
      risk: 'high',
      idempotencyKey: buildMergeUndoWarrantIdempotencyKey(actor.orgId, binding.target, binding.input),
    });

    if (proposal.status === 'denied') {
      throw new CrmDomainError(
        403,
        'ACTION_DENIED',
        proposal.reason || `Action '${action}' denied by Action Ledger`,
        { ...spec.details, action, actionId: proposal.actionId },
      );
    }

    if (proposal.status === 'pending_approval') {
      await events.emit(actor.orgId, 'crm_approval_requested', {
        kind: action,
        target: binding.target,
        action_id: proposal.actionId,
        approval_url: proposal.approvalUrl,
        occurred_at: new Date().toISOString(),
      });
      return {
        allowed: false,
        response: c.json(
          {
            ok: false,
            governed: 'pending_approval' as const,
            actionId: proposal.actionId,
            approvalUrl: proposal.approvalUrl,
            error: {
              code: 'APPROVAL_REQUIRED',
              message,
              details: {
                ...spec.details,
                action,
                governed: 'pending_approval',
                actionId: proposal.actionId,
                approvalUrl: proposal.approvalUrl,
                requires_warrant: true,
              },
            },
          },
          403,
        ),
      };
    }

    if (!proposal.warrantToken || !proposal.actionId) {
      throw new CrmDomainError(403, 'APPROVAL_REQUIRED', message, {
        ...spec.details,
        action,
        requires_warrant: true,
      });
    }

    if (isLocalLedger) {
      const verified = await ledger.verifyWarrant(proposal.warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid || !verified.actionId) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? message, {
          ...spec.details,
          action,
          reason: verified.reason ?? 'invalid_warrant',
        });
      }
      return {
        allowed: true,
        warrant: { actionId: verified.actionId, warrantToken: proposal.warrantToken },
      };
    }

    return {
      allowed: true,
      warrant: { actionId: proposal.actionId, warrantToken: proposal.warrantToken },
    };
  };

  // =========================================================================
  // 1. GET /v1/lists/:slug — List metadata + typed attributes_schema
  // =========================================================================
  app.get('/v1/lists/:slug', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug').trim();
    const list = await getListWithSchema(pool, actor, slug);
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, list.target_object_slug, 'read');
    c.header('cache-control', 'no-store');
    return c.json({ ok: true, list });
  });

  // =========================================================================
  // 2. PATCH /v1/lists/:slug/attributes — Update list custom attributes schema
  // =========================================================================
  app.patch('/v1/lists/:slug/attributes', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug').trim();
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update list attribute schemas');
    }
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Admin role is required to update list attribute schemas');
    }

    const rawBody = await readJsonObject(c);
    const parsed = updateListSchemaRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new CrmDomainError(
        422,
        'VALIDATION_ERROR',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      );
    }

    const existing = await getListWithSchema(pool, actor, slug);
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, existing.target_object_slug, 'update');

    const list = await updateListSchema(pool, actor, slug, parsed.data);
    repo.invalidateOrgCache?.(actor.orgId);

    await events
      .emit(actor.orgId, 'crm_list_schema_updated', {
        list_id: list.id,
        list_slug: list.slug,
        attribute_count: list.attributes_schema.length,
        actor_id: actor.actorId,
        occurred_at: list.updated_at,
      })
      .catch(() => {});

    return c.json({ ok: true, list });
  });

  // =========================================================================
  // 3. GET /v1/lists/:slug/entries — Hydrated entries + relationship scores
  // =========================================================================
  app.get('/v1/lists/:slug/entries', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug').trim();
    const qSortBy = c.req.query('sort_by')?.trim() || undefined;
    const qSortDir = c.req.query('sort_dir')?.trim().toLowerCase() || undefined;
    const qFilterAttr = c.req.query('filter_attr')?.trim() || undefined;
    const qFilterValue = c.req.query('filter_value');

    let sortDir: 'asc' | 'desc' | undefined;
    if (qSortDir !== undefined) {
      if (qSortDir !== 'asc' && qSortDir !== 'desc') {
        throw new CrmDomainError(422, 'VALIDATION_ERROR', "sort_dir must be 'asc' or 'desc'");
      }
      sortDir = qSortDir;
    }

    const out = await getHydratedListEntries(pool, actor, slug, {
      sort_by: qSortBy,
      sort_dir: sortDir,
      filter_attr: qFilterAttr,
      filter_value: qFilterValue !== undefined ? qFilterValue : undefined,
    });

    const policy = await resolveActorPolicy(actor);
    const targetSlug = out.list.target_object_slug;
    assertObjectAccess(policy, targetSlug, 'read');

    const visibleEntries = out.entries
      .filter((entry) => matchesRowScope(entry, policy, targetSlug, actor.actorId, actor.teamIds ?? []))
      .map((entry) => maskHydratedListEntry(entry, policy, targetSlug));

    c.header('cache-control', 'no-store');
    return c.json({ ok: true, list: out.list, entries: visibleEntries });
  });

  // =========================================================================
  // 4. PATCH /v1/lists/:slug/entries/:recordId — Validate & patch entry values
  // =========================================================================
  app.patch('/v1/lists/:slug/entries/:recordId', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug').trim();
    const recordId = assertUuidParam(c.req.param('recordId'), 'recordId');

    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot edit list entry values');
    }

    const rawBody = await readJsonObject(c);
    const parsed = patchListEntryValuesRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new CrmDomainError(
        422,
        'VALIDATION_ERROR',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      );
    }

    const existingList = await getListWithSchema(pool, actor, slug);
    const policy = await resolveActorPolicy(actor);
    const targetSlug = existingList.target_object_slug;
    assertObjectAccess(policy, targetSlug, 'update');

    if (getObjectRule(policy, targetSlug).row_scope !== 'all') {
      const { record } = await repo.getRecord(actor, targetSlug, recordId);
      if (!matchesRowScope(record, policy, targetSlug, actor.actorId, actor.teamIds ?? [])) {
        throw new CrmDomainError(
          403,
          'RBAC_ROW_FORBIDDEN',
          `Role policy restricts updating list entry for '${targetSlug}' record '${recordId}'`,
        );
      }
    }

    const out = await patchListEntryValues(pool, actor, slug, recordId, parsed.data.entry_values, {
      mode: parsed.data.mode,
    });
    const maskedEntry = maskHydratedListEntry(out.entry, policy, targetSlug);
    return c.json({ ok: true, list: out.list, entry: maskedEntry });
  });

  // =========================================================================
  // 5. GET /v1/records/merges — List reversible merge snapshots
  // =========================================================================
  app.get('/v1/records/merges', async (c) => {
    const actor = c.get('actor');
    const qObjectSlug = c.req.query('object_slug')?.trim() || undefined;
    const qRecordId = c.req.query('record_id')?.trim() || undefined;
    const qStatus = c.req.query('status')?.trim().toLowerCase() || undefined;
    const qLimit = c.req.query('limit')?.trim() || undefined;

    if (qObjectSlug && !SLUG_RE.test(qObjectSlug)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid object_slug '${qObjectSlug}'`);
    }
    if (qRecordId && !UUID_RE.test(qRecordId)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid record_id UUID '${qRecordId}'`);
    }

    let status: MergeSnapshotStatus | undefined;
    if (qStatus) {
      if (qStatus !== 'applied' && qStatus !== 'undone') {
        throw new CrmDomainError(422, 'INVALID_REQUEST', "status must be 'applied' or 'undone'");
      }
      status = qStatus;
    }

    let limit = 50;
    if (qLimit) {
      if (!/^\d+$/.test(qLimit)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
      }
      const n = Number(qLimit);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
      }
      limit = n;
    }

    const policy = await resolveActorPolicy(actor);
    if (!qObjectSlug && actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Admin role is required to view org-wide merge history');
    }
    if (qObjectSlug) {
      assertObjectAccess(policy, qObjectSlug, 'read');
    }

    const rawMerges = await listMergeSnapshots(pool, actor, {
      objectSlug: qObjectSlug,
      recordId: qRecordId,
      status,
      limit,
    });

    const merges = rawMerges
      .filter((m) => {
        if (actor.role === 'admin') return true;
        const rule = getObjectRule(policy, m.object_slug);
        if (!rule.object_access.read) return false;
        if (rule.row_scope === 'all') return true;
        return (
          matchesRowScope(m.winner_before_json, policy, m.object_slug, actor.actorId, actor.teamIds ?? []) &&
          matchesRowScope(m.loser_before_json, policy, m.object_slug, actor.actorId, actor.teamIds ?? [])
        );
      })
      .map((m) => ({
        ...m,
        winner_before_json: applyReadFieldMask(m.winner_before_json, policy, m.object_slug),
        loser_before_json: applyReadFieldMask(m.loser_before_json, policy, m.object_slug),
      }));

    c.header('cache-control', 'no-store');
    return c.json({ ok: true, merges });
  });

  // =========================================================================
  // 6. POST /v1/records/merges/:id/undo — Atomic 1-click undo (warrant-gated)
  // =========================================================================
  app.post('/v1/records/merges/:id/undo', async (c) => {
    const actor = c.get('actor');
    const mergeId = assertUuidParam(c.req.param('id'), 'merge id');

    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot undo record merges');
    }

    const rawBody = await readJsonObject(c, { allowEmpty: true });
    const parsed = undoRecordMergeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new CrmDomainError(
        422,
        'VALIDATION_ERROR',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      );
    }

    const snapshot = await getMergeSnapshotById(pool, actor, mergeId);
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, snapshot.object_slug, 'update');
    assertObjectAccess(policy, snapshot.object_slug, 'delete');

    if (getObjectRule(policy, snapshot.object_slug).row_scope !== 'all') {
      const canWinner = matchesRowScope(
        snapshot.winner_before_json,
        policy,
        snapshot.object_slug,
        actor.actorId,
        actor.teamIds ?? [],
      );
      const canLoser = matchesRowScope(
        snapshot.loser_before_json,
        policy,
        snapshot.object_slug,
        actor.actorId,
        actor.teamIds ?? [],
      );
      if (!canWinner || !canLoser) {
        throw new CrmDomainError(
          403,
          'RBAC_ROW_FORBIDDEN',
          `Role policy restricts undoing merge '${mergeId}' on '${snapshot.object_slug}'`,
        );
      }
    }

    const effectiveForce = Boolean(parsed.data.force || parsed.data.force_overwrite_modified);
    let verifiedWarrant: VerifiedWarrant | null = null;

    if (isAgentActor(actor)) {
      const warrantToken = extractWarrantToken(
        parsed.data.warrant_token,
        c.req.header('x-archway-warrant'),
      );
      const gate = await enforceMergeUndoAgentWarrant(c, actor, {
        mergeId,
        warrantToken,
        input: {
          merge_id: mergeId,
          object_slug: snapshot.object_slug,
          winner_id: snapshot.winner_id,
          loser_id: snapshot.loser_id,
          force: effectiveForce,
          reason: parsed.data.reason ?? null,
        },
        details: {
          merge_id: mergeId,
          object_slug: snapshot.object_slug,
          winner_id: snapshot.winner_id,
          loser_id: snapshot.loser_id,
        },
      });
      if (!gate.allowed) return gate.response;
      verifiedWarrant = gate.warrant;
    }

    const effectiveActor: ActorContext = verifiedWarrant
      ? { ...actor, ledgerReceiptId: verifiedWarrant.actionId }
      : actor;

    try {
      const result = await undoRecordMerge(pool, effectiveActor, mergeId, {
        force: effectiveForce,
        reason: parsed.data.reason,
        warrantActionId: verifiedWarrant?.actionId ?? null,
      });

      if (verifiedWarrant && ledger) {
        await ledger.complete(
          verifiedWarrant.actionId,
          verifiedWarrant.warrantToken,
          'succeeded',
          mergeId,
        );
      }

      repo.invalidateOrgCache?.(actor.orgId);

      if (!result.already_undone) {
        await events
          .emit(actor.orgId, 'crm_record_merge_undone', {
            merge_id: mergeId,
            object_slug: result.object_slug,
            winner_id: result.winner_id,
            loser_id: result.loser_id,
            force: effectiveForce,
            actor_id: actor.actorId,
            warrant_action_id: verifiedWarrant?.actionId ?? null,
            occurred_at: new Date().toISOString(),
          })
          .catch(() => {});
      }

      return c.json({ ok: true, ...result });
    } catch (err) {
      if (verifiedWarrant && ledger) {
        await ledger
          .complete(verifiedWarrant.actionId, verifiedWarrant.warrantToken, 'failed', mergeId)
          .catch(() => {});
      }
      throw err;
    }
  });
}
