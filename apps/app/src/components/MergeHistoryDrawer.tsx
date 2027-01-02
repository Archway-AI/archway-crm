'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import { formatHumanLabel, formatShortDate } from '@/lib/format';
import { RotateCcw, ShieldCheck, X } from 'lucide-react';
import { Button, EmptyState } from '@archwayai/ui/ui';

export interface MergeSnapshotSummary {
  id: string;
  object_slug: string;
  winner_id: string;
  loser_id: string;
  winner_label?: string;
  loser_label?: string;
  status: 'applied' | 'undone';
  reason?: string | null;
  applied_fields_json?: string[];
  merged_by: string;
  merged_at: string;
  undone_by?: string | null;
  undone_at?: string | null;
}

export interface UndoMergeOutcome {
  ok: boolean;
  conflict?: boolean;
  alreadyUndone?: boolean;
  error?: string;
  status?: number;
  result?: Record<string, unknown>;
}

export async function fetchMergeHistory(
  opts: { objectSlug?: string; recordId?: string; status?: 'applied' | 'undone'; limit?: number } = {},
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; merges: MergeSnapshotSummary[] } | { ok: false; error: string; status?: number }> {
  const qs = new URLSearchParams();
  if (opts.objectSlug) qs.set('object_slug', opts.objectSlug);
  if (opts.recordId) qs.set('record_id', opts.recordId);
  if (opts.status) qs.set('status', opts.status);
  if (opts.limit) qs.set('limit', String(opts.limit));
  const url = `/api/crm/records/merges${qs.toString() ? `?${qs.toString()}` : ''}`;

  try {
    const res = await fetchFn(url, { cache: 'no-store' });
    const text = await res.text();
    let json: { ok?: boolean; merges?: MergeSnapshotSummary[]; error?: { message?: string } } = {};
    try {
      json = text ? (JSON.parse(text) as typeof json) : {};
    } catch {
      json = {};
    }
    if (!res.ok || !json.ok || !Array.isArray(json.merges)) {
      return {
        ok: false,
        status: res.status,
        error: json.error?.message ?? `Failed to load merge history (HTTP ${res.status}).`,
      };
    }
    return { ok: true, merges: json.merges };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error loading merge history.',
    };
  }
}

export async function executeUndoMerge(
  mergeId: string,
  opts: { force?: boolean; reason?: string } = {},
  fetchFn: typeof fetch = fetch,
): Promise<UndoMergeOutcome> {
  try {
    const res = await fetchFn(`/api/crm/records/merges/${encodeURIComponent(mergeId)}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        ...(opts.force ? { force: true } : {}),
        ...(opts.reason ? { reason: opts.reason } : {}),
      }),
    });
    const text = await res.text();
    let json: {
      ok?: boolean;
      error?: { code?: string; message?: string };
      [key: string]: unknown;
    } = {};
    try {
      json = text ? (JSON.parse(text) as typeof json) : {};
    } catch {
      json = {};
    }
    if (res.status === 409 && json.error?.code === 'MERGE_UNDO_CONFLICT') {
      return {
        ok: false,
        conflict: true,
        status: 409,
        error: json.error.message ?? 'Winner record was modified after this merge.',
      };
    }
    if (res.status === 409 && json.error?.code === 'MERGE_ALREADY_UNDONE') {
      return {
        ok: false,
        alreadyUndone: true,
        status: 409,
        error: json.error.message ?? 'This merge has already been undone.',
      };
    }
    if (!res.ok || !json.ok) {
      return {
        ok: false,
        status: res.status,
        error: json.error?.message ?? `Failed to undo merge (HTTP ${res.status}).`,
      };
    }
    return { ok: true, status: res.status, result: json };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error undoing merge.',
    };
  }
}

export interface MergeHistoryDrawerProps {
  open: boolean;
  objectSlug?: string;
  initialMerges?: readonly MergeSnapshotSummary[];
  initialError?: string | null;
  initialConflictMergeId?: string | null;
  disabled?: boolean;
  onClose: () => void;
  onUndone?: (mergeId: string, result: Record<string, unknown>) => void;
}

export function MergeHistoryDrawer({
  open,
  objectSlug,
  initialMerges,
  initialError = null,
  initialConflictMergeId = null,
  disabled = false,
  onClose,
  onUndone,
}: MergeHistoryDrawerProps) {
  const titleId = useId();
  const [merges, setMerges] = useState<MergeSnapshotSummary[]>(() =>
    initialMerges ? [...initialMerges] : [],
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [busyMergeId, setBusyMergeId] = useState<string | null>(null);
  const [conflictMergeId, setConflictMergeId] = useState<string | null>(initialConflictMergeId);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    const out = await fetchMergeHistory({ objectSlug, limit: 50 });
    setLoading(false);
    if (!out.ok) {
      setError(out.error);
      return;
    }
    setMerges(out.merges);
  }, [objectSlug]);

  useEffect(() => {
    if (!open) return;
    if (initialMerges !== undefined) {
      setMerges([...initialMerges]);
      return;
    }
    void loadHistory();
  }, [open, initialMerges, loadHistory]);

  if (!open) return null;

  const handleUndo = async (mergeId: string, force = false) => {
    if (busyMergeId || disabled) return;
    setBusyMergeId(mergeId);
    setError(null);
    setStatusNotice(null);
    if (!force) {
      setConflictMergeId(null);
      setConflictMessage(null);
    }

    const out = await executeUndoMerge(mergeId, { force });
    setBusyMergeId(null);

    if (out.conflict) {
      setConflictMergeId(mergeId);
      setConflictMessage(
        out.error ??
          'The kept record was edited after this merge. Use Force undo to restore both records to their pre-merge snapshot.',
      );
      return;
    }
    if (!out.ok) {
      setError(out.error ?? 'Could not undo this merge.');
      return;
    }

    setConflictMergeId(null);
    setConflictMessage(null);
    setStatusNotice(
      'Merge undone. Both records and all repointed associations were restored; withdrawn consent and suppressions were preserved.',
    );
    setMerges((prev) =>
      prev.map((m) =>
        m.id === mergeId
          ? { ...m, status: 'undone', undone_at: new Date().toISOString() }
          : m,
      ),
    );
    onUndone?.(mergeId, out.result ?? {});
  };

  return (
    <div
      className="crm-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 60,
        background: 'rgba(15, 23, 42, 0.35)',
        display: 'flex',
        justifyContent: 'flex-end',
      }}
    >
      <div
        className="crm-card"
        style={{
          width: 'min(38rem, 100vw)',
          height: '100%',
          overflowY: 'auto',
          borderRadius: 0,
          padding: '1.25rem',
          display: 'grid',
          alignContent: 'start',
          gap: '1rem',
          background: 'var(--ds-bg, #ffffff)',
        }}
      >
        <div className="crm-section-head" style={{ alignItems: 'flex-start' }}>
          <div>
            <h2 id={titleId} style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
              Merge history &amp; undo
            </h2>
            <p className="crm-dim" style={{ margin: '0.25rem 0 0' }}>
              Every record merge captures a full pre-merge snapshot so you can restore archived records and repointed relationships in one click.
            </p>
          </div>
          <Button variant="ghost" size="sm" aria-label="Close merge history" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>

        <div
          className="crm-subtle-banner"
          style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', fontSize: '0.8125rem' }}
        >
          <ShieldCheck size={15} style={{ flexShrink: 0, marginTop: '0.125rem' }} />
          <span>
            Compliance preservation notice: undoing a merge never weakens withdrawn email consent and never removes entries from the email suppression ledger.
          </span>
        </div>

        {statusNotice && (
          <div
            className="crm-subtle-banner"
            role="status"
            style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
          >
            {statusNotice}
          </div>
        )}

        {error && (
          <div className="crm-gate-callout" role="alert">
            {error}
          </div>
        )}

        {loading ? (
          <p className="crm-dim" role="status">
            Loading merge snapshots…
          </p>
        ) : error && merges.length === 0 ? null : merges.length === 0 ? (
          <EmptyState
            icon={<RotateCcw />}
            title="No record merges recorded"
            description="When duplicate records are merged, their snapshots appear here with 1-click undo."
          />
        ) : (
          <div style={{ display: 'grid', gap: '0.75rem' }}>
            {merges.map((snap) => {
              const isBusy = busyMergeId === snap.id;
              const isConflict = conflictMergeId === snap.id;
              return (
                <article
                  key={snap.id}
                  style={{
                    border: '1px solid var(--ds-line, #e2e8f0)',
                    borderRadius: '0.5rem',
                    padding: '0.875rem',
                    display: 'grid',
                    gap: '0.5rem',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                      <strong>{snap.loser_label ?? snap.loser_id}</strong>
                      <span className="crm-dim">→</span>
                      <strong>{snap.winner_label ?? snap.winner_id}</strong>
                    </div>
                    <span
                      className="crm-state"
                      data-tone={snap.status === 'undone' ? 'muted' : 'ok'}
                    >
                      {snap.status === 'undone' ? 'Undone' : 'Applied'}
                    </span>
                  </div>

                  <div className="crm-dim" style={{ fontSize: '0.8125rem' }}>
                    {formatHumanLabel(snap.object_slug)} · merged {formatShortDate(snap.merged_at)} by {snap.merged_by}
                    {snap.reason ? ` · ${snap.reason}` : ''}
                  </div>

                  {isConflict && (
                    <div className="crm-gate-callout" role="alert" style={{ display: 'grid', gap: '0.5rem' }}>
                      <span>
                        {conflictMessage ??
                          'Winner record was edited after this merge. Force undo will restore pre-merge values while keeping withdrawn consent and suppressions intact.'}
                      </span>
                      <div style={{ display: 'flex', gap: '0.5rem' }}>
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          disabled={isBusy || disabled}
                          onClick={() => void handleUndo(snap.id, true)}
                        >
                          {isBusy ? 'Forcing undo…' : 'Force undo'}
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => {
                            setConflictMergeId(null);
                            setConflictMessage(null);
                          }}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}

                  {snap.status === 'applied' && !isConflict && (
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={isBusy || disabled}
                        onClick={() => void handleUndo(snap.id, false)}
                      >
                        <RotateCcw size={13} /> {isBusy ? 'Undoing…' : 'Undo merge'}
                      </Button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
