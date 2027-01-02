'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Check, Copy, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { Badge, Button, type BadgeTone } from '@archwayai/ui/ui';
import { formatHumanLabel } from '@/lib/format';
import type { LocalWarrantRecord, LocalWarrantStatus, WarrantLedgerMode } from '@/lib/crm-api';

const TARGET_RECORD_RE =
  /^(deal|company|person):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const QUOTE_TARGET_RE =
  /^quote:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const DEAL_SUBJECT_RE =
  /^deal:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export type WarrantFilterStatus = LocalWarrantStatus | 'all';

const FILTER_OPTIONS: readonly { value: WarrantFilterStatus; label: string }[] = [
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'consumed', label: 'Consumed' },
  { value: 'expired', label: 'Expired' },
  { value: 'all', label: 'All' },
];

export interface WarrantActionDescriptor {
  label: string;
  consequence: string;
  riskLabel: string;
}

const KNOWN_ACTION_DESCRIPTORS: Record<string, WarrantActionDescriptor> = {
  'crm.quote.send': {
    label: 'Send quote externally',
    consequence: 'Send quote externally to buyer',
    riskLabel: 'External send',
  },
  'crm.issue_quote': {
    label: 'Send quote externally',
    consequence: 'Send quote externally to buyer',
    riskLabel: 'External send',
  },
  'crm.deal.close_won': {
    label: 'Move deal to Closed Won',
    consequence: 'Move deal to Closed Won and update revenue reporting',
    riskLabel: 'Stage gate',
  },
  'crm.transfer_deal_pipeline': {
    label: 'Transfer deal pipeline',
    consequence: 'Move deal across pipelines or into a protected stage',
    riskLabel: 'Pipeline transfer',
  },
  'crm.bulk.mutate': {
    label: 'Bulk record mutation',
    consequence: 'Modify multiple CRM records in a single operation',
    riskLabel: 'Bulk write',
  },
  'crm.run_field_backfill': {
    label: 'Bulk record mutation',
    consequence: 'Backfill a field across matching CRM records',
    riskLabel: 'Bulk write',
  },
  'crm.apply_field_backfill': {
    label: 'Bulk record mutation',
    consequence: 'Apply staged backfill edits to CRM records',
    riskLabel: 'Bulk write',
  },
  'crm.enrich_batch': {
    label: 'Bulk record mutation',
    consequence: 'Enrich and update a batch of CRM records',
    riskLabel: 'Bulk write',
  },
  'crm.record.merge': {
    label: 'Merge CRM records',
    consequence: 'Merge two CRM records and archive the duplicate',
    riskLabel: 'Destructive merge',
  },
  'crm.merge_records': {
    label: 'Merge CRM records',
    consequence: 'Merge two CRM records and archive the duplicate',
    riskLabel: 'Destructive merge',
  },
  'crm.email.send': {
    label: 'Send external email',
    consequence: 'Send an external email message from this workspace',
    riskLabel: 'External send',
  },
  'crm.send.cadence_email': {
    label: 'Send cadence email',
    consequence: 'Send an external cadence sequence email to a contact',
    riskLabel: 'External send',
  },
  'crm.cadence.send': {
    label: 'Send cadence email',
    consequence: 'Send an external cadence sequence email to a contact',
    riskLabel: 'External send',
  },
  'crm.agent_proposal.execute': {
    label: 'Execute agent proposal',
    consequence: 'Apply a queued agent proposal to CRM records',
    riskLabel: 'Agent execution',
  },
  'crm.manage_pipeline': {
    label: 'Modify pipeline configuration',
    consequence: 'Change workspace pipelines or stage settings',
    riskLabel: 'Schema change',
  },
  'crm.manage_pipeline_stages': {
    label: 'Modify pipeline stages',
    consequence: 'Change protected stage rules or stage order',
    riskLabel: 'Schema change',
  },
};

export function describeWarrantAction(action: string, summary?: string | null): WarrantActionDescriptor {
  const key = action.trim().toLowerCase();
  if (key === 'crm.update.deal') {
    const mentionsClosedWon = typeof summary === 'string' && /closed[_\s-]?won/i.test(summary);
    return mentionsClosedWon
      ? KNOWN_ACTION_DESCRIPTORS['crm.deal.close_won']!
      : {
          label: 'Move deal through gated stage',
          consequence: 'Move deal to Closed Won or another approval-gated stage',
          riskLabel: 'Stage gate',
        };
  }
  const known = KNOWN_ACTION_DESCRIPTORS[key];
  if (known) return known;
  const stripped = key.replace(/^crm\./, '').replaceAll('.', ' ');
  return {
    label: formatHumanLabel(stripped, action),
    consequence: summary?.trim() || 'Execute a governed CRM action with a single-use warrant',
    riskLabel: 'Governed action',
  };
}

export interface WarrantTargetLink {
  raw: string;
  label: string;
  href: string | null;
  objectSlug: 'deal' | 'company' | 'person' | null;
  recordId: string | null;
}

export function parseWarrantTargetLink(target: string, subject?: string | null): WarrantTargetLink {
  const raw = target.trim();
  const match = TARGET_RECORD_RE.exec(raw);
  if (match) {
    const objectSlug = match[1]!.toLowerCase() as 'deal' | 'company' | 'person';
    const recordId = match[2]!;
    return {
      raw,
      label: `${formatHumanLabel(objectSlug)} · ${recordId.slice(0, 8)}…`,
      href: `/records/${objectSlug}/${encodeURIComponent(recordId)}`,
      objectSlug,
      recordId,
    };
  }
  const quoteMatch = QUOTE_TARGET_RE.exec(raw);
  if (quoteMatch) {
    const quoteId = quoteMatch[1]!;
    const dealMatch = typeof subject === 'string' ? DEAL_SUBJECT_RE.exec(subject.trim()) : null;
    if (dealMatch) {
      const dealId = dealMatch[1]!;
      return {
        raw,
        label: `Quote on deal · ${dealId.slice(0, 8)}…`,
        href: `/records/deal/${encodeURIComponent(dealId)}`,
        objectSlug: 'deal',
        recordId: dealId,
      };
    }
    return {
      raw,
      label: `Quote · ${quoteId.slice(0, 8)}…`,
      href: null,
      objectSlug: null,
      recordId: null,
    };
  }
  return { raw, label: raw || '—', href: null, objectSlug: null, recordId: null };
}

export function resolveFocusedWarrantRefreshId(
  focused: Pick<LocalWarrantRecord, 'action_id'> | null,
  focusedWarrantId?: string,
): string | null {
  const id = focused?.action_id ?? focusedWarrantId?.trim();
  return id || null;
}

export function resolveEffectiveWarrantStatus(
  warrant: Pick<LocalWarrantRecord, 'status' | 'expires_at'>,
  nowMs: number = Date.now(),
): LocalWarrantStatus {
  if (warrant.status === 'pending' || warrant.status === 'approved') {
    const expiresMs = Date.parse(warrant.expires_at);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      return 'expired';
    }
  }
  return warrant.status;
}

export function parseWarrantReceipt(
  reason: string | null | undefined,
): { outcome: string; providerRef: string | null } | null {
  if (!reason || !reason.startsWith('receipt:')) return null;
  const rest = reason.slice('receipt:'.length);
  const idx = rest.indexOf(':');
  if (idx === -1) {
    return { outcome: rest.trim() || 'unknown', providerRef: null };
  }
  return {
    outcome: rest.slice(0, idx).trim() || 'unknown',
    providerRef: rest.slice(idx + 1).trim() || null,
  };
}

export function formatWarrantActor(requestedBy: string, actorKind: string): { display: string; kindLabel: string; isAgent: boolean } {
  const isAgent = actorKind.toLowerCase() === 'agent' || requestedBy.startsWith('agent:');
  const cleaned = requestedBy.replace(/^(?:agent|user):/i, '');
  return {
    display: cleaned || requestedBy || 'Unknown actor',
    kindLabel: isAgent ? 'Agent' : formatHumanLabel(actorKind, 'Human'),
    isAgent,
  };
}

export function formatWarrantTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const day = date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const time = date.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  });
  return `${day}, ${time} UTC`;
}

export function formatDigestPreview(sha256: string): string {
  const clean = sha256.trim();
  if (clean.length <= 20) return clean || '—';
  return `sha256:${clean.slice(0, 12)}…${clean.slice(-6)}`;
}

export function warrantStatusMeta(status: LocalWarrantStatus): { label: string; tone: BadgeTone } {
  switch (status) {
    case 'pending':
      return { label: 'Pending', tone: 'warn' };
    case 'approved':
      return { label: 'Approved', tone: 'ok' };
    case 'consumed':
      return { label: 'Consumed', tone: 'info' };
    case 'rejected':
      return { label: 'Rejected', tone: 'err' };
    case 'expired':
      return { label: 'Expired', tone: 'neutral' };
  }
}

function useOptionalRouter(): ReturnType<typeof useRouter> | null {
  try {
    return useRouter();
  } catch {
    return null;
  }
}

export interface WarrantApprovalPanelProps {
  initialWarrants?: LocalWarrantRecord[];
  focusedWarrantId?: string;
  focusedWarrant?: LocalWarrantRecord | null;
  focusedWarrantNotFound?: boolean;
  warrantMode?: WarrantLedgerMode;
  warrantError?: string;
  initialNowMs?: number;
}

interface IssuedWarrantReceipt {
  token: string;
  expiresAt: string;
}

export function WarrantApprovalPanel({
  initialWarrants,
  focusedWarrantId,
  focusedWarrant = null,
  focusedWarrantNotFound = false,
  warrantMode = 'local',
  warrantError,
  initialNowMs,
}: WarrantApprovalPanelProps) {
  const router = useOptionalRouter();
  const initialMatchedFocus =
    focusedWarrant ??
    (focusedWarrantId ? initialWarrants?.find((w) => w.action_id === focusedWarrantId) ?? null : null);

  const [mode, setMode] = useState<WarrantLedgerMode>(warrantMode);
  const [statusFilter, setStatusFilter] = useState<WarrantFilterStatus>('pending');
  const [warrants, setWarrants] = useState<LocalWarrantRecord[]>(() => initialWarrants ?? []);
  const [focused, setFocused] = useState<LocalWarrantRecord | null>(initialMatchedFocus);
  const [focusedMissing, setFocusedMissing] = useState<boolean>(Boolean(focusedWarrantNotFound));
  const [loadingList, setLoadingList] = useState(false);
  const [loadingFocused, setLoadingFocused] = useState(false);
  const [checkedFocusId, setCheckedFocusId] = useState<string | null>(
    initialMatchedFocus ? initialMatchedFocus.action_id : focusedWarrantNotFound ? (focusedWarrantId ?? null) : null,
  );
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [rejectingActionId, setRejectingActionId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [issuedTokens, setIssuedTokens] = useState<Record<string, IssuedWarrantReceipt>>({});
  const [copiedActionId, setCopiedActionId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(
    warrantError && warrantMode === 'unavailable'
      ? { tone: 'err', text: 'Could not load standalone warrants. Try refreshing.' }
      : null,
  );
  const [nowMs, setNowMs] = useState<number>(() => initialNowMs ?? Date.now());
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  const fetchList = async (nextStatus: WarrantFilterStatus = statusFilter) => {
    setLoadingList(true);
    setFeedback(null);
    try {
      const qs = new URLSearchParams({ status: nextStatus, limit: '50' });
      const res = await fetch(`/api/crm/warrants/pending?${qs.toString()}`, { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        mode?: 'local' | 'external';
        previewMode?: boolean;
        warrants?: LocalWarrantRecord[];
        error?: { message?: string };
      } | null;
      if (res.status === 401 || res.status === 403) {
        setMode('unauthorized');
        setWarrants([]);
        return;
      }
      if (!res.ok || !json?.ok) {
        setFeedback({ tone: 'err', text: json?.error?.message || 'Could not load warrants.' });
        return;
      }
      setNowMs(Date.now());
      setMode(json.previewMode ? 'preview' : json.mode === 'external' ? 'external' : 'local');
      setWarrants(Array.isArray(json.warrants) ? json.warrants : []);
    } catch {
      setFeedback({ tone: 'err', text: 'Could not load warrants. Check your connection and try again.' });
    } finally {
      setLoadingList(false);
    }
  };

  const fetchFocused = async (actionId: string) => {
    setLoadingFocused(true);
    try {
      const res = await fetch(`/api/crm/warrants/${encodeURIComponent(actionId)}`, { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        mode?: 'local' | 'external';
        previewMode?: boolean;
        warrant?: LocalWarrantRecord | null;
        error?: { code?: string; message?: string };
      } | null;
      if (res.status === 401 || res.status === 403) {
        setMode('unauthorized');
        setFocused(null);
        return;
      }
      if (res.status === 404 || json?.error?.code === 'WARRANT_NOT_FOUND') {
        setFocused(null);
        setFocusedMissing(true);
        return;
      }
      if (!res.ok || !json?.ok) {
        setFeedback({ tone: 'err', text: json?.error?.message || 'Could not inspect requested warrant.' });
        return;
      }
      setNowMs(Date.now());
      setMode(json.previewMode ? 'preview' : json.mode === 'external' ? 'external' : 'local');
      setFocused(json.warrant ?? null);
      setFocusedMissing(!json.warrant && json.mode !== 'external');
    } catch {
      setFeedback({ tone: 'err', text: 'Could not inspect requested warrant.' });
    } finally {
      setLoadingFocused(false);
    }
  };

  useEffect(() => {
    if (!focusedWarrantId || mode === 'unauthorized' || mode === 'external') return;
    if (focused?.action_id === focusedWarrantId || checkedFocusId === focusedWarrantId) return;
    setFocusedMissing(false);
    setCheckedFocusId(focusedWarrantId);
    void fetchFocused(focusedWarrantId);
  }, [focusedWarrantId, mode, checkedFocusId]);

  const syncUpdatedWarrant = (updated: LocalWarrantRecord) => {
    setNowMs(Date.now());
    setFocused((prev) => (prev && prev.action_id === updated.action_id ? updated : prev));
    setWarrants((prev) => {
      const exists = prev.some((w) => w.action_id === updated.action_id);
      if (statusFilter === 'all' || statusFilter === updated.status) {
        return exists
          ? prev.map((w) => (w.action_id === updated.action_id ? updated : w))
          : [updated, ...prev];
      }
      return prev.filter((w) => w.action_id !== updated.action_id);
    });
  };

  const handleApprove = async (warrant: LocalWarrantRecord) => {
    const actionId = warrant.action_id;
    setBusyActionId(actionId);
    setFeedback(null);
    try {
      const res = await fetch(`/api/crm/warrants/${encodeURIComponent(actionId)}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        warrant?: LocalWarrantRecord;
        warrant_token?: string;
        expires_at?: string;
        error?: { code?: string; message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.warrant) {
        setFeedback({
          tone: 'err',
          text: json?.error?.message || 'Could not approve warrant. Refresh and check its current status.',
        });
        if (res.status === 409) {
          void fetchList(statusFilter);
          const refreshId = resolveFocusedWarrantRefreshId(focused, focusedWarrantId);
          if (refreshId) void fetchFocused(refreshId);
        }
        return;
      }
      if (json.warrant_token) {
        setIssuedTokens((prev) => ({
          ...prev,
          [actionId]: {
            token: json.warrant_token!,
            expiresAt: json.expires_at ?? json.warrant!.expires_at,
          },
        }));
      }
      setFocused(json.warrant);
      setFocusedMissing(false);
      setCheckedFocusId(json.warrant.action_id);
      syncUpdatedWarrant(json.warrant);
      setRejectingActionId((prev) => (prev === actionId ? null : prev));
      setFeedback({
        tone: 'ok',
        text: `Approved ${actionId}. Provide the issued warrant token to the requesting agent.`,
      });
      router?.refresh();
    } catch {
      setFeedback({ tone: 'err', text: 'Could not confirm warrant approval. Refresh before retrying.' });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleReject = async (warrant: LocalWarrantRecord) => {
    const actionId = warrant.action_id;
    setBusyActionId(actionId);
    setFeedback(null);
    try {
      const trimmedReason = rejectReason.trim();
      const res = await fetch(`/api/crm/warrants/${encodeURIComponent(actionId)}/reject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(trimmedReason ? { reason: trimmedReason } : {}),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        warrant?: LocalWarrantRecord;
        error?: { code?: string; message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.warrant) {
        setFeedback({
          tone: 'err',
          text: json?.error?.message || 'Could not reject warrant. Refresh and check its current status.',
        });
        if (res.status === 409) {
          void fetchList(statusFilter);
          const refreshId = resolveFocusedWarrantRefreshId(focused, focusedWarrantId);
          if (refreshId) void fetchFocused(refreshId);
        }
        return;
      }
      syncUpdatedWarrant(json.warrant);
      setRejectingActionId(null);
      setRejectReason('');
      setFeedback({
        tone: 'warn',
        text: `Rejected ${actionId}${json.warrant.reason ? ` — ${json.warrant.reason}` : '.'}`,
      });
      router?.refresh();
    } catch {
      setFeedback({ tone: 'err', text: 'Could not confirm warrant rejection. Refresh before retrying.' });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleCopyToken = async (actionId: string, token: string) => {
    try {
      await navigator.clipboard.writeText(token);
      setCopiedActionId(actionId);
      setTimeout(() => setCopiedActionId((curr) => (curr === actionId ? null : curr)), 1800);
    } catch {
      setFeedback({ tone: 'warn', text: 'Clipboard unavailable; select and copy the warrant token directly.' });
    }
  };

  const renderWarrantCard = (warrant: LocalWarrantRecord, isFocusedCard: boolean) => {
    const effectiveStatus = resolveEffectiveWarrantStatus(warrant, nowMs);
    const statusBadge = warrantStatusMeta(effectiveStatus);
    const descriptor = describeWarrantAction(warrant.action, warrant.summary);
    const targetInfo = parseWarrantTargetLink(warrant.target, warrant.subject);
    const actor = formatWarrantActor(warrant.requested_by, warrant.requested_actor_kind);
    const receipt = parseWarrantReceipt(warrant.reason);
    const issued = issuedTokens[warrant.action_id];
    const isBusy = busyActionId === warrant.action_id;
    const isPendingActionable = effectiveStatus === 'pending';
    const isRejectOpen = rejectingActionId === warrant.action_id;

    return (
      <article
        key={isFocusedCard ? `focused-${warrant.action_id}` : warrant.action_id}
        className={isFocusedCard ? 'crm-card crm-card-agent' : 'crm-card'}
        aria-label={`${descriptor.label} (${warrant.action_id})`}
        data-warrant-id={warrant.action_id}
        data-warrant-status={effectiveStatus}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'grid', gap: '0.25rem' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
              {isFocusedCard ? (
                <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>{descriptor.label}</h3>
              ) : (
                <strong style={{ fontSize: '0.9375rem' }}>{descriptor.label}</strong>
              )}
              <Badge className="crm-badge" tone={statusBadge.tone}>
                {statusBadge.label}
              </Badge>
              <span className="crm-pill">{descriptor.riskLabel}</span>
            </div>
            <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--ds-foreground)' }}>
              {warrant.summary?.trim() || descriptor.consequence}
            </p>
            {warrant.summary?.trim() && warrant.summary.trim() !== descriptor.consequence && (
              <p className="crm-help" style={{ margin: 0 }}>
                Consequence: {descriptor.consequence}
              </p>
            )}
          </div>
          {!isFocusedCard && (
            <Link
              className="crm-btn crm-btn-sm"
              href={`/governance?warrant=${encodeURIComponent(warrant.action_id)}`}
            >
              Inspect
            </Link>
          )}
        </div>

        <dl className="crm-plain-facts" style={{ paddingBlock: '0.5rem', margin: 0 }}>
          <dt>Action ID</dt>
          <dd>
            <code className="crm-mono" style={{ fontSize: '0.8125rem' }}>
              {warrant.action_id}
            </code>
          </dd>

          <dt>Initiating actor</dt>
          <dd style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.375rem', flexWrap: 'wrap' }}>
            <span>{actor.display}</span>
            <Badge className="crm-badge" tone={actor.isAgent ? 'agent' : 'neutral'}>
              {actor.kindLabel}
            </Badge>
            <code className="crm-mono crm-dim" style={{ fontSize: '0.75rem' }}>
              {warrant.requested_by}
            </code>
          </dd>

          <dt>Target</dt>
          <dd style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
            {targetInfo.href ? (
              <Link href={targetInfo.href} style={{ fontWeight: 500, textDecoration: 'underline' }}>
                {targetInfo.label}
              </Link>
            ) : (
              <span>{targetInfo.label}</span>
            )}
            <code className="crm-mono crm-dim" style={{ fontSize: '0.75rem' }}>
              {warrant.target}
            </code>
          </dd>

          <dt>Subject</dt>
          <dd>
            <code className="crm-mono" style={{ fontSize: '0.8125rem' }}>
              {warrant.subject}
            </code>
          </dd>

          <dt>Action key</dt>
          <dd>
            <code className="crm-mono" style={{ fontSize: '0.8125rem' }}>
              {warrant.action}
            </code>
          </dd>

          <dt>Input digest</dt>
          <dd>
            <code className="crm-mono" style={{ fontSize: '0.75rem' }} title={warrant.input_digest_sha256}>
              {formatDigestPreview(warrant.input_digest_sha256)}
            </code>
          </dd>

          <dt>Expires</dt>
          <dd>
            <time dateTime={warrant.expires_at}>{formatWarrantTimestamp(warrant.expires_at)}</time>
          </dd>

          {warrant.approved_by && (
            <>
              <dt>{effectiveStatus === 'rejected' ? 'Rejected by' : 'Approved by'}</dt>
              <dd>
                <code className="crm-mono" style={{ fontSize: '0.8125rem' }}>
                  {warrant.approved_by}
                </code>
              </dd>
            </>
          )}

          {warrant.consumed_at && (
            <>
              <dt>Consumed at</dt>
              <dd>
                <time dateTime={warrant.consumed_at}>{formatWarrantTimestamp(warrant.consumed_at)}</time>
              </dd>
            </>
          )}
        </dl>

        {issued && effectiveStatus === 'approved' && (
          <div className="crm-subtle-banner" role="status" aria-live="polite" style={{ display: 'grid', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', fontWeight: 600 }}>
              <ShieldCheck size={15} aria-hidden="true" />
              <span>Single-use warrant token issued</span>
            </div>
            <p style={{ margin: 0, fontSize: '0.8125rem' }}>
              Provide this warrant token to the requesting agent to execute the approved action. Expires{' '}
              <time dateTime={issued.expiresAt}>{formatWarrantTimestamp(issued.expiresAt)}</time>.
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
              <input
                type="text"
                readOnly
                aria-label="Issued warrant token"
                className="crm-input crm-mono"
                value={issued.token}
                onFocus={(e) => e.currentTarget.select()}
                style={{ flex: '1 1 18rem', fontSize: '0.75rem' }}
              />
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                onClick={() => void handleCopyToken(warrant.action_id, issued.token)}
              >
                {copiedActionId === warrant.action_id ? (
                  <>
                    <Check size={14} aria-hidden="true" /> Copied
                  </>
                ) : (
                  <>
                    <Copy size={14} aria-hidden="true" /> Copy warrant token
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {!issued && effectiveStatus === 'approved' && (
          <div className="crm-subtle-banner" role="status">
            <span>
              Approved{warrant.approved_by ? ` by ${warrant.approved_by}` : ''}. Single-use warrant tokens are displayed
              only at approval time; waiting for the requesting agent to redeem before{' '}
              <time dateTime={warrant.expires_at}>{formatWarrantTimestamp(warrant.expires_at)}</time>.
            </span>
          </div>
        )}

        {effectiveStatus === 'consumed' && (
          <div className="crm-subtle-banner" role="status">
            <span>
              Executed and consumed{warrant.consumed_at ? ` at ${formatWarrantTimestamp(warrant.consumed_at)}` : ''}.
              {receipt
                ? ` Receipt: ${formatHumanLabel(receipt.outcome)}${receipt.providerRef ? ` (${receipt.providerRef})` : ''}.`
                : ''}
            </span>
          </div>
        )}

        {effectiveStatus === 'rejected' && (
          <div className="crm-gate-callout" role="status">
            <span>
              Rejected{warrant.approved_by ? ` by ${warrant.approved_by}` : ''}.
              {warrant.reason ? ` Reason: ${warrant.reason}` : ''}
            </span>
          </div>
        )}

        {effectiveStatus === 'expired' && (
          <div className="crm-approval-callout" role="status">
            <span>
              Expired at <time dateTime={warrant.expires_at}>{formatWarrantTimestamp(warrant.expires_at)}</time>. The
              requesting agent must submit a new action request.
            </span>
          </div>
        )}

        {isPendingActionable ? (
          <div style={{ display: 'grid', gap: '0.625rem' }}>
            <div className="crm-panel-buttons">
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                disabled={isBusy}
                onClick={() => void handleApprove(warrant)}
              >
                {isBusy ? 'Approving…' : 'Approve'}
              </button>
              {!isRejectOpen ? (
                <button
                  type="button"
                  className="crm-btn crm-btn-danger crm-btn-sm"
                  disabled={isBusy}
                  onClick={() => {
                    setRejectingActionId(warrant.action_id);
                    setRejectReason('');
                  }}
                >
                  Reject
                </button>
              ) : null}
            </div>
            {isRejectOpen && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleReject(warrant);
                }}
                style={{
                  display: 'grid',
                  gap: '0.5rem',
                  paddingTop: '0.5rem',
                  borderTop: '1px solid var(--ds-line)',
                }}
              >
                <div className="crm-form-field">
                  <label htmlFor={`warrant-reject-reason-${warrant.action_id}`} className="crm-form-label">
                    Rejection reason (optional)
                  </label>
                  <input
                    id={`warrant-reject-reason-${warrant.action_id}`}
                    className="crm-input"
                    maxLength={500}
                    placeholder="e.g. Missing signed purchase order"
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    disabled={isBusy}
                  />
                </div>
                <div className="crm-panel-buttons">
                  <button type="submit" className="crm-btn crm-btn-danger crm-btn-sm" disabled={isBusy}>
                    <X size={14} aria-hidden="true" /> {isBusy ? 'Rejecting…' : 'Confirm reject'}
                  </button>
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    disabled={isBusy}
                    onClick={() => {
                      setRejectingActionId(null);
                      setRejectReason('');
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        ) : (
          <div className="crm-panel-buttons">
            <button type="button" className="crm-btn crm-btn-primary crm-btn-sm" disabled>
              Approve
            </button>
            <button type="button" className="crm-btn crm-btn-sm" disabled>
              Reject
            </button>
          </div>
        )}
      </article>
    );
  };

  const pendingCount =
    statusFilter === 'pending'
      ? warrants.filter((w) => resolveEffectiveWarrantStatus(w, nowMs) === 'pending').length
      : undefined;

  return (
    <section
      className="crm-setting-stack"
      role="region"
      aria-label="Standalone warrant approvals"
      data-warrant-mode={mode}
      data-hydrated={hydrated ? 'true' : 'false'}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.5rem',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600 }}>Approvals inbox</h2>
          {pendingCount != null && pendingCount > 0 && (
            <Badge className="crm-badge" tone="warn">
              {pendingCount} pending
            </Badge>
          )}
          {mode === 'preview' && <Badge className="crm-badge">Sample mode</Badge>}
        </div>
        {mode !== 'unauthorized' && mode !== 'external' && (
          <Button
            variant="secondary"
            disabled={loadingList || loadingFocused || Boolean(busyActionId)}
            onClick={() => {
              void fetchList(statusFilter);
              const refreshId = resolveFocusedWarrantRefreshId(focused, focusedWarrantId);
              if (refreshId) void fetchFocused(refreshId);
            }}
          >
            {loadingList || loadingFocused ? 'Refreshing…' : 'Refresh inbox'}
          </Button>
        )}
      </div>

      {feedback && (
        <div
          className={
            feedback.tone === 'err'
              ? 'crm-gate-callout'
              : feedback.tone === 'warn'
                ? 'crm-approval-callout'
                : 'crm-subtle-banner'
          }
          role={feedback.tone === 'err' ? 'alert' : 'status'}
          aria-live="polite"
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            onClick={() => setFeedback(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {mode === 'unauthorized' && (
        <div className="crm-approval-callout" role="alert">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600 }}>
            <ShieldAlert size={16} aria-hidden="true" />
            <span>Administrator sign-in required</span>
          </div>
          <p style={{ margin: 0 }}>
            Only a signed-in workspace administrator can inspect, approve, or reject governed action warrants
            {focusedWarrantId ? ` (${focusedWarrantId})` : ''}.
          </p>
        </div>
      )}

      {mode === 'external' && (
        <div className="crm-subtle-banner" role="status">
          <span>
            This workspace is connected to an external Archway Action Ledger. Review and approve governed warrants in
            your Action Ledger cockpit.
          </span>
        </div>
      )}

      {mode !== 'unauthorized' && mode !== 'external' && (
        <>
          {focusedWarrantId && loadingFocused && !focused && !focusedMissing && (
            <div className="crm-subtle-banner" role="status" aria-live="polite">
              <span>Loading requested warrant {focusedWarrantId}…</span>
            </div>
          )}

          {focusedWarrantId && focusedMissing && !focused && (
            <div className="crm-gate-callout" role="alert">
              <strong>Approval request not found</strong>
              <span>
                Warrant <code className="crm-mono">{focusedWarrantId}</code> does not exist in this workspace or belongs
                to a different organization.
              </span>
            </div>
          )}

          {focused && renderWarrantCard(focused, true)}

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.5rem',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Filter warrants by status">
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === opt.value}
                  className="crm-chip-toggle"
                  data-active={statusFilter === opt.value ? 'true' : undefined}
                  disabled={loadingList}
                  onClick={() => {
                    setStatusFilter(opt.value);
                    void fetchList(opt.value);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {warrants.length === 0 ? (
            <div className="crm-card">
              <p className="crm-help" style={{ margin: 0 }}>
                {statusFilter === 'pending'
                  ? 'No pending approval requests right now.'
                  : `No ${statusFilter === 'all' ? '' : `${statusFilter} `}warrants recorded yet.`}
              </p>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: '0.75rem' }}>
              {warrants
                .filter((w) => !focused || w.action_id !== focused.action_id)
                .map((w) => renderWarrantCard(w, false))}
              {focused && warrants.length === 1 && warrants[0]!.action_id === focused.action_id && (
                <p className="crm-help" style={{ margin: 0 }}>
                  Showing the requested warrant above.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
