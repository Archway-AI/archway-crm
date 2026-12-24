export interface ActionLedgerClientConfig {
  url: string;
  apiKey: string;
  fetch?: typeof fetch;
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
}

export interface WarrantVerificationResult {
  valid: boolean;
  actionId: string;
  warrantToken: string;
  reason?: string;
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
  verifyWarrant(warrantToken: string, expectedAction: string): Promise<WarrantVerificationResult>;
  complete(
    actionId: string,
    warrantToken: string,
    outcome: 'succeeded' | 'failed' | 'unknown',
    providerRef?: string,
  ): Promise<ActionCompletionResult>;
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

  async verifyWarrant(warrantToken: string, expectedAction: string): Promise<WarrantVerificationResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/warrants/verify`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ warrant: warrantToken, expected_action: expectedAction }),
    });
    if (!res.ok) {
      const text = await res.text();
      return { valid: false, actionId: '', warrantToken, reason: `HTTP ${res.status}: ${text}` };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const returnedAction = typeof body.action === 'string' ? body.action : undefined;
    if (returnedAction && expectedAction && returnedAction !== expectedAction) {
      return {
        valid: false,
        actionId: String(body.actionId ?? ''),
        warrantToken,
        reason: `Warrant action mismatch: expected ${expectedAction}, got ${returnedAction}`,
      };
    }
    return {
      valid: Boolean(body.valid ?? body.ok),
      actionId: String(body.actionId ?? ''),
      warrantToken,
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
