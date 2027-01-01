import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  CrmDomainError,
  CrmLocalWarrantRepository,
  toPublicLocalWarrant,
  type ActorContext,
  type LocalWarrantStatus,
  type PublicLocalWarrant,
} from '@archwayai/crm-db';
import {
  computeCanonicalInputDigest,
  type ActionCompletionResult,
  type ActionDryRunResult,
  type ActionLedgerPort,
  type ActionProposalInput,
  type WarrantVerificationBinding,
  type WarrantVerificationResult,
} from './ledger.js';

const ORG_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const LOCAL_ACTION_ID_RE = /^act_local_([0-9a-f]{2,128})_([0-9a-f]{16,32}(?:_[0-9a-f]{8,16})?)$/;
const WARRANT_PREFIX = 'war_local_v1';
const DEFAULT_TTL_MS = 30 * 60_000;

export interface LocalLedgerActorContext {
  orgId: string;
  actorId: string;
  role: ActorContext['role'];
  actorKind: ActorContext['actorKind'];
  isAgent?: boolean;
}

const localLedgerActorStore = new AsyncLocalStorage<LocalLedgerActorContext>();

export function runWithLocalLedgerActor<T>(actor: ActorContext, fn: () => T): T {
  return localLedgerActorStore.run(
    {
      orgId: actor.orgId,
      actorId: actor.actorId,
      role: actor.role,
      actorKind: actor.actorKind,
      isAgent: actor.actorKind === 'agent' || Boolean(actor.agentPrincipal),
    },
    fn,
  );
}

export function getActiveLocalLedgerActor(): LocalLedgerActorContext | undefined {
  return localLedgerActorStore.getStore();
}

export function formatLocalActionId(orgId: string, idempotencyKey: string, nonceHex?: string): string {
  if (!ORG_ID_RE.test(orgId)) {
    throw new CrmDomainError(422, 'INVALID_ORG_ID', `Invalid org_id '${orgId}' for local warrant`);
  }
  const orgHex = Buffer.from(orgId, 'utf8').toString('hex');
  const keyHash = sha256Hex(idempotencyKey).slice(0, 24);
  return nonceHex ? `act_local_${orgHex}_${keyHash}_${nonceHex}` : `act_local_${orgHex}_${keyHash}`;
}

export function parseOrgIdFromLocalActionId(actionId: string): string | null {
  const m = LOCAL_ACTION_ID_RE.exec(actionId);
  if (!m) return null;
  const orgHex = m[1]!;
  if (orgHex.length % 2 !== 0) return null;
  const decoded = Buffer.from(orgHex, 'hex').toString('utf8');
  return ORG_ID_RE.test(decoded) ? decoded : null;
}

export function signLocalWarrant(actionId: string, signingSecret: string): string {
  const sig = createHmac('sha256', signingSecret)
    .update(`${WARRANT_PREFIX}:${actionId}`)
    .digest('base64url');
  return `${WARRANT_PREFIX}.${actionId}.${sig}`;
}

export function parseAndVerifyLocalWarrant(
  warrantToken: string,
  signingSecret: string,
): { valid: true; actionId: string; orgId: string } | { valid: false; reason: string } {
  const trimmed = warrantToken.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== WARRANT_PREFIX) {
    return { valid: false, reason: 'Malformed local warrant token' };
  }
  const actionId = parts[1]!;
  const providedSig = parts[2]!;
  const orgId = parseOrgIdFromLocalActionId(actionId);
  if (!orgId) {
    return { valid: false, reason: 'Invalid local warrant action identifier' };
  }
  const expectedSig = createHmac('sha256', signingSecret)
    .update(`${WARRANT_PREFIX}:${actionId}`)
    .digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: 'Invalid local warrant signature' };
  }
  return { valid: true, actionId, orgId };
}

export interface PostgresLocalActionLedgerConfig {
  pool: ConstructorParameters<typeof CrmLocalWarrantRepository>[0];
  signingSecret: string;
  defaultOrgId?: string;
  approvalBaseUrl?: string;
  ttlMs?: number;
}

/**
 * PostgreSQL-backed standalone ActionLedgerPort (`public.crm_local_warrants`)
 * with HMAC-SHA256 signed, single-use, target/subject/input-digest-bound warrants.
 */
export class PostgresLocalActionLedger implements ActionLedgerPort {
  readonly repo: CrmLocalWarrantRepository;
  private readonly signingSecret: string;
  private readonly defaultOrgId: string;
  private readonly approvalBaseUrl: string;
  private readonly ttlMs: number;

  constructor(cfg: PostgresLocalActionLedgerConfig) {
    if (!cfg.signingSecret?.trim()) {
      throw new Error('PostgresLocalActionLedger requires a non-empty signingSecret');
    }
    this.repo = new CrmLocalWarrantRepository(cfg.pool);
    this.signingSecret = cfg.signingSecret;
    this.defaultOrgId = cfg.defaultOrgId ?? 'org_demo';
    this.approvalBaseUrl = (cfg.approvalBaseUrl ?? 'http://127.0.0.1:3020').replace(/\/+$/, '');
    this.ttlMs = cfg.ttlMs ?? DEFAULT_TTL_MS;
  }

  private resolveRequestActor(req: ActionProposalInput): {
    orgId: string;
    actorId: string;
    actorRole: string;
    actorKind: string;
    isAgent: boolean;
    autoApprove: boolean;
  } {
    const active = localLedgerActorStore.getStore();
    const subjectOrgMatch = /^org:([a-zA-Z0-9_-]{1,64})$/.exec(req.subject);
    const orgId =
      active?.orgId ||
      req.metadata?.org_id?.trim() ||
      subjectOrgMatch?.[1] ||
      this.defaultOrgId;
    const actorId = active?.actorId || req.metadata?.actor_id?.trim() || 'unknown';
    const actorRole = active?.role || req.metadata?.actor_role?.trim() || 'rep';
    const activeActorKind = active
      ? active.isAgent
        ? 'agent'
        : active.actorKind === 'person'
          ? 'human'
          : active.actorKind
      : undefined;
    const actorKind = activeActorKind || req.metadata?.actor_kind?.trim() || 'human';
    const isAgent = Boolean(active?.isAgent) || actorKind === 'agent';
    const autoApprove =
      !isAgent &&
      actorRole === 'admin' &&
      req.metadata?.auto_approve !== false;

    return { orgId, actorId, actorRole, actorKind, isAgent, autoApprove };
  }

  private approvalUrlFor(actionId: string): string {
    return `${this.approvalBaseUrl}/governance?warrant=${encodeURIComponent(actionId)}`;
  }

  async propose(req: ActionProposalInput): Promise<
    | { status: 'approved'; actionId: string; warrantToken: string }
    | { status: 'pending_approval'; actionId: string; approvalUrl: string }
    | { status: 'denied'; actionId: string; reason: string }
  > {
    const resolved = this.resolveRequestActor(req);
    const inputDigest = computeCanonicalInputDigest(req.input);
    const baseActionId = formatLocalActionId(resolved.orgId, req.idempotencyKey);
    const existing = await this.repo.findByActionId(resolved.orgId, baseActionId);

    let actionIdToInsert = baseActionId;
    if (existing) {
      if (existing.status === 'rejected') {
        return {
          status: 'denied',
          actionId: existing.action_id,
          reason: existing.reason ?? 'Warrant request was rejected',
        };
      }
      if (existing.status === 'pending' && Date.parse(existing.expires_at) > Date.now()) {
        if (existing.input_digest_sha256 !== inputDigest) {
          return {
            status: 'denied',
            actionId: existing.action_id,
            reason: 'Idempotency key conflict: input digest mismatch',
          };
        }
        if (resolved.autoApprove) {
          const warrantToken = signLocalWarrant(existing.action_id, this.signingSecret);
          await this.repo.approvePendingWarrant(resolved.orgId, existing.action_id, {
            approvedBy: resolved.actorId,
            warrantSha256: sha256Hex(warrantToken),
            expiresAt: new Date(Date.now() + this.ttlMs),
          });
          return { status: 'approved', actionId: existing.action_id, warrantToken };
        }
        return {
          status: 'pending_approval',
          actionId: existing.action_id,
          approvalUrl: this.approvalUrlFor(existing.action_id),
        };
      }
      if (existing.status === 'approved' && Date.parse(existing.expires_at) > Date.now()) {
        if (existing.input_digest_sha256 !== inputDigest) {
          return {
            status: 'denied',
            actionId: existing.action_id,
            reason: 'Idempotency key conflict: input digest mismatch',
          };
        }
        if (resolved.autoApprove && existing.approved_by === resolved.actorId) {
          return {
            status: 'approved',
            actionId: existing.action_id,
            warrantToken: signLocalWarrant(existing.action_id, this.signingSecret),
          };
        }
        return {
          status: 'pending_approval',
          actionId: existing.action_id,
          approvalUrl: this.approvalUrlFor(existing.action_id),
        };
      }
      // Prior warrant was already consumed or expired; allocate a fresh action_id so prior tokens stay permanently unreplayable.
      actionIdToInsert = formatLocalActionId(resolved.orgId, req.idempotencyKey, randomBytes(4).toString('hex'));
    }

    const expiresAt = new Date(Date.now() + this.ttlMs);
    if (resolved.autoApprove) {
      const warrantToken = signLocalWarrant(actionIdToInsert, this.signingSecret);
      await this.repo.insertWarrant(resolved.orgId, {
        actionId: actionIdToInsert,
        action: req.action,
        target: req.target,
        subject: req.subject,
        inputDigestSha256: inputDigest,
        status: 'approved',
        warrantSha256: sha256Hex(warrantToken),
        requestedBy: resolved.actorId,
        requestedActorKind: resolved.actorKind,
        approvedBy: resolved.actorId,
        summary: req.metadata?.summary ?? `${req.action} on ${req.target}`,
        expiresAt,
      });
      return { status: 'approved', actionId: actionIdToInsert, warrantToken };
    }

    await this.repo.insertWarrant(resolved.orgId, {
      actionId: actionIdToInsert,
      action: req.action,
      target: req.target,
      subject: req.subject,
      inputDigestSha256: inputDigest,
      status: 'pending',
      warrantSha256: null,
      requestedBy: resolved.actorId,
      requestedActorKind: resolved.actorKind,
      approvedBy: null,
      summary: req.metadata?.summary ?? `${req.action} on ${req.target}`,
      expiresAt,
    });
    return {
      status: 'pending_approval',
      actionId: actionIdToInsert,
      approvalUrl: this.approvalUrlFor(actionIdToInsert),
    };
  }

  async dryRun(req: ActionProposalInput): Promise<ActionDryRunResult> {
    const resolved = this.resolveRequestActor(req);
    if (resolved.autoApprove) {
      return {
        verdict: 'auto_approve',
        reason: 'Human administrator auto-approved by local standalone warrant ledger',
        source: 'action_ledger',
      };
    }
    return {
      verdict: 'require_approval',
      reason: 'Requires human administrator approval in local standalone warrant ledger',
      source: 'action_ledger',
    };
  }

  async verifyWarrant(
    warrantToken: string,
    expectedAction: string,
    binding?: WarrantVerificationBinding,
  ): Promise<WarrantVerificationResult> {
    const parsed = parseAndVerifyLocalWarrant(warrantToken, this.signingSecret);
    if (!parsed.valid) {
      return { valid: false, actionId: '', warrantToken, reason: parsed.reason };
    }
    const active = localLedgerActorStore.getStore();
    if (active?.orgId && active.orgId !== parsed.orgId) {
      return {
        valid: false,
        actionId: parsed.actionId,
        warrantToken,
        reason: 'Warrant organization mismatch',
      };
    }

    const res = await this.repo.verifyAndConsumeWarrant(parsed.orgId, {
      actionId: parsed.actionId,
      warrantSha256: sha256Hex(warrantToken.trim()),
      expectedAction,
      target: binding?.target,
      subject: binding?.subject,
      inputDigest: binding?.inputDigest,
    });
    if (!res.valid) {
      return { valid: false, actionId: res.actionId, warrantToken, reason: res.reason };
    }
    return {
      valid: true,
      actionId: res.row.action_id,
      warrantToken,
      target: res.row.target,
      subject: res.row.subject,
      inputDigest: res.row.input_digest_sha256,
    };
  }

  async complete(
    actionId: string,
    warrantToken: string,
    outcome: 'succeeded' | 'failed' | 'unknown',
    providerRef?: string,
  ): Promise<ActionCompletionResult> {
    const parsed = parseAndVerifyLocalWarrant(warrantToken, this.signingSecret);
    if (!parsed.valid || parsed.actionId !== actionId) {
      throw new CrmDomainError(403, 'INVALID_WARRANT', 'Cannot complete local action: invalid warrant signature');
    }
    await this.repo.recordReceipt(parsed.orgId, actionId, { outcome, providerRef });
    return {
      receiptId: `rcpt_local_${sha256Hex(`${actionId}:${outcome}:${providerRef ?? ''}`).slice(0, 24)}`,
      status: outcome,
    };
  }

  async recordReceipt(
    actionId: string,
    warrantToken: string,
    outcome: 'succeeded' | 'failed' | 'unknown',
    providerRef?: string,
  ): Promise<ActionCompletionResult> {
    return this.complete(actionId, warrantToken, outcome, providerRef);
  }

  async approvePendingWarrant(
    ctx: ActorContext,
    actionId: string,
  ): Promise<{ warrant: PublicLocalWarrant; warrantToken: string }> {
    if (ctx.actorKind === 'agent' || ctx.agentPrincipal) {
      throw new CrmDomainError(403, 'AGENT_ADMIN_FORBIDDEN', 'Agents cannot approve warrants');
    }
    if (ctx.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Admin role is required to approve pending warrants');
    }
    const tokenOrgId = parseOrgIdFromLocalActionId(actionId);
    if (!tokenOrgId || tokenOrgId !== ctx.orgId) {
      throw new CrmDomainError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    const warrantToken = signLocalWarrant(actionId, this.signingSecret);
    const row = await this.repo.approvePendingWarrant(ctx.orgId, actionId, {
      approvedBy: ctx.actorId,
      warrantSha256: sha256Hex(warrantToken),
      expiresAt: new Date(Date.now() + this.ttlMs),
    });
    return { warrant: toPublicLocalWarrant(row), warrantToken };
  }

  async rejectPendingWarrant(
    ctx: ActorContext,
    actionId: string,
    reason?: string,
  ): Promise<PublicLocalWarrant> {
    if (ctx.actorKind === 'agent' || ctx.agentPrincipal) {
      throw new CrmDomainError(403, 'AGENT_ADMIN_FORBIDDEN', 'Agents cannot reject warrants');
    }
    if (ctx.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Admin role is required to reject pending warrants');
    }
    const row = await this.repo.rejectPendingWarrant(ctx.orgId, actionId, {
      rejectedBy: ctx.actorId,
      reason,
    });
    return toPublicLocalWarrant(row);
  }

  async listWarrants(
    ctx: ActorContext,
    opts?: { status?: LocalWarrantStatus | 'all'; limit?: number },
  ): Promise<PublicLocalWarrant[]> {
    if (ctx.actorKind === 'agent' || ctx.agentPrincipal) {
      throw new CrmDomainError(403, 'AGENT_ADMIN_FORBIDDEN', 'Agents cannot inspect workspace warrants');
    }
    if (ctx.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Admin role is required to inspect workspace warrants');
    }
    return this.repo.listWarrants(ctx.orgId, opts);
  }
}
