import { sha256Hex } from '@archwayai/crm-contracts/server';

export interface ActionLedgerClientConfig {
  url: string;
  apiKey: string;
  fetch?: typeof fetch;
}

export interface ActionProposalMetadata {
  org_id?: string;
  actor_id?: string;
  actor_role?: string;
  actor_kind?: string;
  auto_approve?: boolean;
  summary?: string;
}

export interface ActionProposalInput {
  action: string;
  target: string;
  subject: string;
  input: Record<string, unknown>;
  risk: 'low' | 'standard' | 'high';
  amountCents?: number;
  currency?: string;
  idempotencyKey: string;
  metadata?: ActionProposalMetadata;
}

export interface WarrantVerificationBinding {
  target?: string;
  subject?: string;
  inputDigest?: string;
}

export interface GovernedWarrantBinding {
  action: string;
  target: string;
  subject: string;
  input: Record<string, unknown>;
  inputDigest: string;
}

export interface WarrantVerificationResult {
  valid: boolean;
  actionId: string;
  warrantToken: string;
  reason?: string;
  target?: string;
  subject?: string;
  inputDigest?: string;
}

export interface ActionCompletionResult {
  receiptId: string;
  status: 'succeeded' | 'failed' | 'unknown';
}

export interface ActionDryRunResult {
  verdict: 'auto_approve' | 'require_approval' | 'deny';
  reason?: string;
  policyId?: string;
  source: 'action_ledger';
}

export interface ActionLedgerPort {
  propose(input: ActionProposalInput): Promise<
    | { status: 'approved'; actionId: string; warrantToken: string }
    | { status: 'pending_approval'; actionId: string; approvalUrl: string }
    | { status: 'denied'; actionId: string; reason: string }
  >;
  dryRun?(input: ActionProposalInput): Promise<ActionDryRunResult>;
  verifyWarrant(
    warrantToken: string,
    expectedAction: string,
    binding?: WarrantVerificationBinding,
  ): Promise<WarrantVerificationResult>;
  complete(
    actionId: string,
    warrantToken: string,
    outcome: 'succeeded' | 'failed' | 'unknown',
    providerRef?: string,
  ): Promise<ActionCompletionResult>;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalizeValue(v);
  }
  return out;
}

export function computeCanonicalInputDigest(input: unknown): string {
  return sha256Hex(JSON.stringify(canonicalizeValue(input)) ?? 'null');
}

export function buildWarrantBinding(spec: {
  action: string;
  target: string;
  subject: string;
  input: Record<string, unknown>;
}): GovernedWarrantBinding {
  return {
    ...spec,
    inputDigest: computeCanonicalInputDigest(spec.input),
  };
}

export function buildQuoteIssueWarrantBinding(
  quote: {
    id?: unknown;
    deal_id?: unknown;
    version_num?: unknown;
    total_cents?: unknown;
    currency?: unknown;
  },
  recipientEmail: string,
): GovernedWarrantBinding {
  const quoteId = String(quote.id ?? '');
  const dealId = String(quote.deal_id ?? '');
  return buildWarrantBinding({
    action: 'crm.issue_quote',
    target: `quote:${quoteId}`,
    subject: `deal:${dealId}`,
    input: {
      quote_id: quoteId,
      deal_id: dealId,
      version_num: Number(quote.version_num ?? 1),
      recipient_email: recipientEmail.trim().toLowerCase(),
      total_cents: Number(quote.total_cents ?? 0),
      currency: String(quote.currency ?? 'USD'),
    },
  });
}

export function buildRecordUpdateWarrantBinding(opts: {
  objectSlug: string;
  recordId: string;
  subject: string;
  patch: Record<string, unknown>;
}): GovernedWarrantBinding {
  return buildWarrantBinding({
    action: `crm.update.${opts.objectSlug}`,
    target: `${opts.objectSlug}:${opts.recordId}`,
    subject: opts.subject,
    input: {
      object_slug: opts.objectSlug,
      record_id: opts.recordId,
      patch: opts.patch,
    },
  });
}

/**
 * Zero-dependency HTTP client for Archway Action Ledger v2's 4 machine endpoints:
 *   POST /v1/actions
 *   POST /v1/warrants/verify
 *   POST /v1/actions/:id/complete
 */
export class HttpActionLedgerClient implements ActionLedgerPort {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly cfg: ActionLedgerClientConfig) {
    this.baseUrl = cfg.url.replace(/\/+$/, '');
    this.fetchImpl = cfg.fetch ?? fetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${this.cfg.apiKey}`,
      'content-type': 'application/json',
      ...extra,
    };
  }

  async propose(input: ActionProposalInput) {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/actions`, {
      method: 'POST',
      headers: this.headers({ 'idempotency-key': input.idempotencyKey }),
      body: JSON.stringify({
        action: input.action,
        target: input.target,
        subject: input.subject,
        input: input.input,
        risk: input.risk,
        amountCents: input.amountCents,
        currency: input.currency,
      }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (res.status === 200) {
      const warrant = (body.warrant as Record<string, unknown> | undefined) ?? body;
      return {
        status: 'approved' as const,
        actionId: String(body.actionId ?? (body.action as Record<string, unknown> | undefined)?.id ?? ''),
        warrantToken: String(warrant.token ?? body.warrantToken ?? ''),
      };
    }
    if (res.status === 202) {
      const actionObj = body.action as Record<string, unknown> | undefined;
      return {
        status: 'pending_approval' as const,
        actionId: String(body.actionId ?? actionObj?.id ?? ''),
        approvalUrl: String(
          body.approvalUrl ?? actionObj?.approvalUrl ?? body.approval_url ?? `${this.baseUrl}/requests`,
        ),
      };
    }
    return {
      status: 'denied' as const,
      actionId: String(body.actionId ?? ''),
      reason: String(body.message ?? body.code ?? `HTTP ${res.status}`),
    };
  }

  async dryRun(input: ActionProposalInput): Promise<ActionDryRunResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/actions?dryRun=true`, {
      method: 'POST',
      headers: this.headers({ 'idempotency-key': input.idempotencyKey }),
      body: JSON.stringify({
        action: input.action,
        target: input.target,
        subject: input.subject,
        input: input.input,
        risk: input.risk,
        amountCents: input.amountCents,
        currency: input.currency,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const decisionRaw = String(
      body.decision ??
        (body.policy as Record<string, unknown> | undefined)?.decision ??
        (body.evaluation as Record<string, unknown> | undefined)?.decision ??
        '',
    ).toLowerCase();
    if (decisionRaw.includes('deny') || decisionRaw.includes('block') || res.status === 403) {
      return {
        verdict: 'deny',
        reason: String(body.reason ?? body.message ?? 'Denied by Action Ledger policy'),
        policyId: body.policyId ? String(body.policyId) : undefined,
        source: 'action_ledger',
      };
    }
    if (decisionRaw.includes('auto') || decisionRaw === 'allow' || decisionRaw === 'approved') {
      return {
        verdict: 'auto_approve',
        reason: body.reason ? String(body.reason) : 'Auto-approved by Action Ledger policy',
        policyId: body.policyId ? String(body.policyId) : undefined,
        source: 'action_ledger',
      };
    }
    return {
      verdict: 'require_approval',
      reason: String(body.reason ?? body.message ?? 'Requires human approval in Action Ledger'),
      policyId: body.policyId ? String(body.policyId) : undefined,
      source: 'action_ledger',
    };
  }

  async verifyWarrant(
    warrantToken: string,
    expectedAction: string,
    binding?: WarrantVerificationBinding,
  ): Promise<WarrantVerificationResult> {
    const reqBody: Record<string, unknown> = {
      warrant: warrantToken,
      expected_action: expectedAction,
    };
    if (binding?.target) reqBody.expected_target = binding.target;
    if (binding?.subject) reqBody.expected_subject = binding.subject;
    if (binding?.inputDigest) reqBody.expected_input_digest = binding.inputDigest;

    const res = await this.fetchImpl(`${this.baseUrl}/v1/warrants/verify`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(reqBody),
    });
    if (!res.ok) {
      const text = await res.text();
      return { valid: false, actionId: '', warrantToken, reason: `HTTP ${res.status}: ${text}` };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const actionObj =
      body.action && typeof body.action === 'object' && !Array.isArray(body.action)
        ? (body.action as Record<string, unknown>)
        : undefined;
    const actionId = String(body.actionId ?? actionObj?.id ?? '');
    const returnedAction =
      typeof body.action === 'string'
        ? body.action
        : typeof actionObj?.action === 'string'
          ? actionObj.action
          : undefined;
    if (returnedAction && expectedAction && returnedAction !== expectedAction) {
      return {
        valid: false,
        actionId,
        warrantToken,
        reason: `Warrant action mismatch: expected ${expectedAction}, got ${returnedAction}`,
      };
    }

    const returnedTarget =
      typeof body.target === 'string'
        ? body.target
        : typeof actionObj?.target === 'string'
          ? actionObj.target
          : undefined;
    if (binding?.target && returnedTarget && returnedTarget !== binding.target) {
      return {
        valid: false,
        actionId,
        warrantToken,
        target: returnedTarget,
        reason: `Warrant target mismatch: expected ${binding.target}, got ${returnedTarget}`,
      };
    }

    const returnedSubject =
      typeof body.subject === 'string'
        ? body.subject
        : typeof actionObj?.subject === 'string'
          ? actionObj.subject
          : undefined;
    if (binding?.subject && returnedSubject && returnedSubject !== binding.subject) {
      return {
        valid: false,
        actionId,
        warrantToken,
        subject: returnedSubject,
        reason: `Warrant subject mismatch: expected ${binding.subject}, got ${returnedSubject}`,
      };
    }

    const returnedDigest =
      typeof body.inputDigest === 'string'
        ? body.inputDigest
        : typeof body.input_digest === 'string'
          ? body.input_digest
          : typeof actionObj?.inputDigest === 'string'
            ? actionObj.inputDigest
            : typeof actionObj?.input_digest === 'string'
              ? actionObj.input_digest
              : undefined;
    if (binding?.inputDigest && returnedDigest && returnedDigest !== binding.inputDigest) {
      return {
        valid: false,
        actionId,
        warrantToken,
        inputDigest: returnedDigest,
        reason: 'Warrant input digest mismatch',
      };
    }

    return {
      valid: Boolean(body.valid ?? body.ok),
      actionId,
      warrantToken,
      target: returnedTarget,
      subject: returnedSubject,
      inputDigest: returnedDigest,
      reason: body.reason ? String(body.reason) : undefined,
    };
  }

  async complete(
    actionId: string,
    warrantToken: string,
    outcome: 'succeeded' | 'failed' | 'unknown',
    providerRef?: string,
  ): Promise<ActionCompletionResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/actions/${encodeURIComponent(actionId)}/complete`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ warrant: warrantToken, outcome, providerRef }),
    });
    if (!res.ok) {
      throw new Error(`Action Ledger complete failed (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as Record<string, unknown>;
    const receipt = (body.receipt as Record<string, unknown> | undefined) ?? body;
    return {
      receiptId: String(receipt.id ?? body.receiptId ?? ''),
      status: outcome,
    };
  }
}
