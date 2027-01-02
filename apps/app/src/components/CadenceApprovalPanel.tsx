'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Badge, Button, Card, CardHeader, CardTitle, CardDescription, type BadgeTone } from '@archwayai/ui/ui';
import { formatHumanLabel } from '@/lib/format';
import type { AgentProposalRecord } from '@/lib/crm-api';

export interface CadenceSendDisplayDetails {
  id: string;
  status: string;
  cadenceRunId: string | null;
  cadenceSlug: string;
  stepNumber: number | null;
  totalSteps: number | null;
  recipientEmail: string;
  mailboxEmail: string;
  subject: string;
  bodyText: string;
  originActorType: string;
  personId: string | null;
  headline: string;
  rationale: string;
  ledgerActionId: string | null;
  ledgerReceiptId: string | null;
}

export function extractCadenceSendDetails(proposal: AgentProposalRecord): CadenceSendDisplayDetails {
  const payload = (proposal.payload_json ?? {}) as Record<string, unknown>;
  const stepIndex = Number(payload.step_index);
  const stepNumber =
    Number.isInteger(Number(payload.step_number)) && Number(payload.step_number) >= 1
      ? Number(payload.step_number)
      : Number.isInteger(stepIndex) && stepIndex >= 0
        ? stepIndex + 1
        : null;
  const totalSteps =
    Number.isInteger(Number(payload.total_steps)) && Number(payload.total_steps) >= 1
      ? Number(payload.total_steps)
      : null;

  return {
    id: String(proposal.id),
    status: String(proposal.status ?? 'pending'),
    cadenceRunId: typeof payload.cadence_run_id === 'string' ? payload.cadence_run_id : null,
    cadenceSlug: typeof payload.cadence_slug === 'string' && payload.cadence_slug.trim() ? payload.cadence_slug : 'cadence',
    stepNumber,
    totalSteps,
    recipientEmail:
      typeof payload.recipient_email === 'string' && payload.recipient_email.trim()
        ? payload.recipient_email.trim()
        : typeof proposal.person_email === 'string'
          ? proposal.person_email
          : '',
    mailboxEmail:
      typeof payload.mailbox_email === 'string' && payload.mailbox_email.trim()
        ? payload.mailbox_email.trim()
        : 'Assigned mailbox',
    subject: String(proposal.draft_reply_subject ?? payload.subject ?? proposal.headline ?? ''),
    bodyText: String(proposal.draft_reply_text ?? payload.body_text ?? ''),
    originActorType: typeof payload.origin_actor_type === 'string' ? payload.origin_actor_type : 'human',
    personId: typeof proposal.person_id === 'string' ? proposal.person_id : null,
    headline: String(proposal.headline ?? 'Approve cadence send'),
    rationale: String(proposal.rationale ?? ''),
    ledgerActionId: typeof proposal.ledger_action_id === 'string' ? proposal.ledger_action_id : null,
    ledgerReceiptId: typeof proposal.ledger_receipt_id === 'string' ? proposal.ledger_receipt_id : null,
  };
}

function proposalStatusTone(status: string): BadgeTone {
  switch (status) {
    case 'pending':
      return 'warn';
    case 'executed':
      return 'ok';
    case 'approved':
      return 'info';
    case 'declined':
      return 'err';
    default:
      return 'neutral';
  }
}

export interface CadenceDecisionNotice {
  tone: 'ok' | 'warn' | 'err';
  text: string;
  actionUrl?: string;
  actionLabel?: string;
}

export interface CadenceDecisionApiPayload {
  ok?: boolean;
  status?: string;
  actionId?: string;
  approvalUrl?: string;
  proposal?: AgentProposalRecord;
  ledgerReceiptId?: string | null;
  error?: { message?: string };
}

function sanitizeApprovalUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveCadenceDecisionOutcome(
  decision: 'approve' | 'decline',
  details: Pick<CadenceSendDisplayDetails, 'stepNumber' | 'recipientEmail'>,
  httpOk: boolean,
  httpStatus: number,
  json: CadenceDecisionApiPayload,
): {
  kind: 'pending_approval' | 'executed' | 'declined' | 'error';
  notice: CadenceDecisionNotice;
  actionId?: string;
  approvalUrl?: string;
} {
  if (!httpOk || !json.ok) {
    return {
      kind: 'error',
      notice: {
        tone: 'err',
        text: json.error?.message || 'Could not apply cadence approval decision.',
      },
    };
  }
  if (decision === 'approve' && (httpStatus === 202 || json.status === 'pending_approval')) {
    const safeUrl = sanitizeApprovalUrl(json.approvalUrl);
    return {
      kind: 'pending_approval',
      actionId: json.actionId,
      approvalUrl: safeUrl,
      notice: {
        tone: 'warn',
        text: `Action Ledger approval required before sending cadence step ${details.stepNumber ?? 1} to ${details.recipientEmail}${json.actionId ? ` (${json.actionId})` : ''}. No email has been sent yet.`,
        ...(safeUrl ? { actionUrl: safeUrl, actionLabel: 'Approve in Action Ledger' } : {}),
      },
    };
  }
  if (decision === 'approve') {
    if (json.status !== 'executed') {
      return {
        kind: 'error',
        notice: {
          tone: 'err',
          text: 'Cadence step was not sent. Refresh to inspect the latest proposal status.',
        },
      };
    }
    return {
      kind: 'executed',
      notice: {
        tone: 'ok',
        text: `Approved and sent cadence step ${details.stepNumber ?? 1} to ${details.recipientEmail}${json.ledgerReceiptId ? ` (receipt ${json.ledgerReceiptId})` : ''}.`,
      },
    };
  }
  return {
    kind: 'declined',
    notice: {
      tone: 'ok',
      text: `Declined cadence step ${details.stepNumber ?? 1} for ${details.recipientEmail} and paused the cadence run.`,
    },
  };
}

export async function submitCadenceProposalDecision(
  proposal: AgentProposalRecord,
  decision: 'approve' | 'decline',
  fetchImpl: typeof fetch = fetch,
) {
  const details = extractCadenceSendDetails(proposal);
  const res = await fetchImpl(`/api/crm/agent-proposals/${encodeURIComponent(details.id)}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      decision === 'approve'
        ? {
            decision: 'approve',
            ...(details.recipientEmail ? { expected_recipient: details.recipientEmail } : {}),
          }
        : {
            decision: 'decline',
            reason_code: 'approval_declined',
          },
    ),
  });
  const json = (await res.json().catch(() => ({}))) as CadenceDecisionApiPayload;
  const outcome = resolveCadenceDecisionOutcome(decision, details, res.ok, res.status, json);
  return { details, json, outcome };
}

export function CadenceApprovalPanel({
  initialProposals,
  focusedProposalId,
  deferLoad = false,
  initialNotice = null,
}: {
  initialProposals?: AgentProposalRecord[];
  focusedProposalId?: string;
  deferLoad?: boolean;
  initialNotice?: CadenceDecisionNotice | null;
}) {
  const initialCadence = (initialProposals ?? []).filter((p) => p.kind === 'cadence_send');
  const [proposals, setProposals] = useState<AgentProposalRecord[]>(initialCadence);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<CadenceDecisionNotice | null>(initialNotice);
  const [loaded, setLoaded] = useState(initialProposals !== undefined);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  const loadProposals = async () => {
    try {
      const statusParam = focusedProposalId ? 'all' : 'pending';
      const res = await fetch(`/api/crm/agent-proposals?status=${statusParam}&limit=50`);
      if (!res.ok) return;
      const json = (await res.json()) as { proposals?: AgentProposalRecord[] };
      if (Array.isArray(json.proposals)) {
        setProposals(json.proposals.filter((p) => p.kind === 'cadence_send'));
      }
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    if (deferLoad || initialProposals !== undefined) return;
    void loadProposals();
  }, [deferLoad, focusedProposalId]);

  const focused = focusedProposalId
    ? proposals.find((p) => p.id === focusedProposalId) ?? null
    : null;
  const visible = proposals.filter((p) => p.status === 'pending' || p.id === focusedProposalId);

  if (!loaded && !focusedProposalId) return null;
  if (visible.length === 0 && !focusedProposalId) return null;

  const decide = async (proposal: AgentProposalRecord, decision: 'approve' | 'decline') => {
    const details = extractCadenceSendDetails(proposal);
    setBusyId(`${details.id}:${decision}`);
    setNotice(null);
    try {
      const { json, outcome } = await submitCadenceProposalDecision(proposal, decision);
      setNotice(outcome.notice);
      if (outcome.kind === 'error') {
        await loadProposals();
        return;
      }
      if (outcome.kind === 'pending_approval') {
        if (outcome.actionId) {
          setProposals((prev) =>
            prev.map((row) =>
              row.id === details.id ? { ...row, ledger_action_id: outcome.actionId } : row,
            ),
          );
        }
        return;
      }
      if (json.proposal) {
        setProposals((prev) => prev.map((row) => (row.id === details.id ? json.proposal! : row)));
      } else {
        await loadProposals();
      }
    } catch {
      setNotice({
        tone: 'err',
        text: 'Could not confirm the cadence approval decision. Refresh before retrying.',
      });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card className="crm-cadence-approvals-card" data-testid="cadence-approval-panel" data-hydrated={hydrated ? 'true' : 'false'}>
      <CardHeader>
        <CardTitle>Cadence Send Approvals</CardTitle>
        <CardDescription>
          Review outbound cadence emails queued by agents or approval-gated steps before minting a single-use send warrant.
        </CardDescription>
      </CardHeader>
      <div style={{ padding: '0 1.25rem 1.25rem', display: 'grid', gap: '0.75rem' }}>
        {notice && (
          <div className="crm-subtle-banner" role={notice.tone === 'err' ? 'alert' : 'status'}>
            <span>{notice.text}</span>
            {notice.actionUrl && (
              <>
                {' '}
                <a
                  href={notice.actionUrl}
                  target={notice.actionUrl.startsWith('/') ? undefined : '_blank'}
                  rel={notice.actionUrl.startsWith('/') ? undefined : 'noopener noreferrer'}
                  className="crm-btn crm-btn-sm"
                >
                  {notice.actionLabel ?? 'Approve in Action Ledger'}
                </a>
              </>
            )}
          </div>
        )}
        {focusedProposalId && !focused && loaded && (
          <div className="crm-subtle-banner" role="status">
            <span>Cadence approval proposal {focusedProposalId} was not found or is no longer accessible.</span>
          </div>
        )}
        {visible.map((proposal) => {
          const d = extractCadenceSendDetails(proposal);
          const isFocused = focusedProposalId === d.id;
          const isPending = d.status === 'pending';
          return (
            <div
              key={d.id}
              data-proposal-id={d.id}
              style={{
                border: isFocused ? '2px solid var(--crm-ink, #111)' : '1px solid var(--crm-border, #e2e8f0)',
                borderRadius: '0.5rem',
                padding: '0.875rem',
                display: 'grid',
                gap: '0.5rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <strong>{d.headline}</strong>
                <div style={{ display: 'flex', gap: '0.375rem', alignItems: 'center' }}>
                  {d.originActorType === 'agent' && <Badge tone="info">Agent-enrolled</Badge>}
                  <Badge tone={proposalStatusTone(d.status)}>{formatHumanLabel(d.status, d.status)}</Badge>
                </div>
              </div>
              <dl className="crm-plain-facts" style={{ margin: 0 }}>
                <dt>Recipient</dt>
                <dd>{d.recipientEmail || '—'}</dd>
                <dt>Sender mailbox</dt>
                <dd>{d.mailboxEmail}</dd>
                <dt>Cadence</dt>
                <dd>
                  <span className="crm-mono">{d.cadenceSlug}</span>
                  {d.stepNumber != null ? ` · Step ${d.stepNumber}${d.totalSteps ? ` of ${d.totalSteps}` : ''}` : ''}
                </dd>
                <dt>Subject</dt>
                <dd>{d.subject || '—'}</dd>
              </dl>
              <pre
                style={{
                  margin: 0,
                  padding: '0.625rem',
                  borderRadius: '0.375rem',
                  background: 'var(--crm-surface-muted, #f8fafc)',
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                  fontFamily: 'inherit',
                  fontSize: '0.85rem',
                }}
              >
                {d.bodyText || '—'}
              </pre>
              {d.ledgerReceiptId && (
                <small className="crm-muted">
                  Warrant action <span className="crm-mono">{d.ledgerActionId}</span> · Receipt{' '}
                  <span className="crm-mono">{d.ledgerReceiptId}</span>
                </small>
              )}
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                {isPending && (
                  <>
                    <Button
                      variant="ink"
                      size="sm"
                      disabled={busyId !== null}
                      onClick={() => void decide(proposal, 'approve')}
                    >
                      {busyId === `${d.id}:approve` ? 'Approving & sending…' : 'Approve & Send'}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busyId !== null}
                      onClick={() => void decide(proposal, 'decline')}
                    >
                      {busyId === `${d.id}:decline` ? 'Declining…' : 'Decline'}
                    </Button>
                  </>
                )}
                {d.personId && (
                  <Link className="crm-btn crm-btn-sm" href={`/records/person/${encodeURIComponent(d.personId)}`}>
                    View contact
                  </Link>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
