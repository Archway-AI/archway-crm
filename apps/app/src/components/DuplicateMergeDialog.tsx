'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeftRight, CheckCircle2, GitMerge, RefreshCw, X } from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel } from '@/lib/format';

export interface DuplicateCandidatePair {
  object_slug: string;
  score_bps: number;
  match_band: string;
  reason: string;
  winner: Record<string, unknown>;
  loser: Record<string, unknown>;
  differing_fields: string[];
}

interface FieldSpec {
  key: string;
  label: string;
  kind?: 'text' | 'money' | 'enum';
}

const COMPANY_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Company Name' },
  { key: 'domain_norm', label: 'Domain' },
  { key: 'industry', label: 'Industry' },
  { key: 'arr_cents', label: 'ARR', kind: 'money' },
  { key: 'lifecycle_stage', label: 'Lifecycle', kind: 'enum' },
  { key: 'owner_id', label: 'Owner' },
];

const PERSON_FIELDS: FieldSpec[] = [
  { key: 'first_name', label: 'First Name' },
  { key: 'last_name', label: 'Last Name' },
  { key: 'title', label: 'Title' },
  { key: 'primary_email_norm', label: 'Email' },
  { key: 'consent_state', label: 'Consent', kind: 'enum' },
  { key: 'owner_id', label: 'Owner' },
];

function displayVal(val: unknown, kind?: FieldSpec['kind']): string {
  if (val === null || val === undefined || String(val).trim() === '') return 'Empty';
  if (kind === 'money') return formatCurrencyCents(Number(val));
  if (kind === 'enum') return formatHumanLabel(String(val));
  return String(val);
}

function recordLabel(slug: string, rec: Record<string, unknown>): string {
  if (slug === 'company') return String(rec.name ?? rec.domain_norm ?? rec.id);
  const full = `${String(rec.first_name ?? '')} ${String(rec.last_name ?? '')}`.trim();
  return full || String(rec.primary_email_norm ?? rec.id);
}

export function DuplicateMergeDialog({
  open,
  objectSlug,
  onClose,
  onMerged,
}: {
  open: boolean;
  objectSlug: string;
  onClose: () => void;
  onMerged: (winnerId: string, loserId: string, winningFields: Record<string, unknown>) => void;
}) {
  const [candidates, setCandidates] = useState<DuplicateCandidatePair[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [swapped, setSwapped] = useState(false);
  const [fieldChoices, setFieldChoices] = useState<Record<string, 'winner' | 'loser'>>({});
  const [merging, setMerging] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [mergedCount, setMergedCount] = useState(0);

  const fields = objectSlug === 'company' ? COMPANY_FIELDS : PERSON_FIELDS;

  const loadCandidates = useCallback(async () => {
    if (objectSlug !== 'company' && objectSlug !== 'person') return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(objectSlug)}/duplicates`);
      const json = (await res.json()) as {
        ok?: boolean;
        candidates?: DuplicateCandidatePair[];
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setErrorMsg(json.error?.message ?? `Failed to scan duplicates (${res.status}).`);
        return;
      }
      setCandidates(Array.isArray(json.candidates) ? json.candidates : []);
      setSelectedIdx(0);
      setSwapped(false);
      setFieldChoices({});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error scanning duplicates.');
    } finally {
      setLoading(false);
    }
  }, [objectSlug]);

  useEffect(() => {
    if (!open) return;
    setMergedCount(0);
    void loadCandidates();
  }, [open, loadCandidates]);

  const activePair = candidates[selectedIdx] ?? null;
  const winnerRec = useMemo(
    () => (activePair ? (swapped ? activePair.loser : activePair.winner) : null),
    [activePair, swapped],
  );
  const loserRec = useMemo(
    () => (activePair ? (swapped ? activePair.winner : activePair.loser) : null),
    [activePair, swapped],
  );

  useEffect(() => {
    if (!winnerRec || !loserRec) return;
    const defaults: Record<string, 'winner' | 'loser'> = {};
    for (const f of fields) {
      const wEmpty = winnerRec[f.key] === null || winnerRec[f.key] === undefined || String(winnerRec[f.key]).trim() === '';
      const lEmpty = loserRec[f.key] === null || loserRec[f.key] === undefined || String(loserRec[f.key]).trim() === '';
      defaults[f.key] = wEmpty && !lEmpty ? 'loser' : 'winner';
    }
    setFieldChoices(defaults);
  }, [fields, loserRec, winnerRec]);

  if (!open) return null;

  const handleMerge = async () => {
    if (!winnerRec || !loserRec) return;
    const winnerId = String(winnerRec.id);
    const loserId = String(loserRec.id);
    const winningFields: Record<string, unknown> = {};
    for (const f of fields) {
      if (fieldChoices[f.key] === 'loser' && String(winnerRec[f.key] ?? '') !== String(loserRec[f.key] ?? '')) {
        winningFields[f.key] = loserRec[f.key];
      }
    }

    setMerging(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(objectSlug)}/merge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          winner_id: winnerId,
          loser_id: loserId,
          reason: `Side-by-side merge (${Math.round((activePair?.score_bps ?? 0) / 100)}% match)`,
          ...(Object.keys(winningFields).length > 0 ? { winning_fields: winningFields } : {}),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setErrorMsg(json.error?.message ?? `Merge failed (${res.status}).`);
        return;
      }
      onMerged(winnerId, loserId, winningFields);
      setMergedCount((c) => c + 1);
      setCandidates((prev) =>
        prev.filter((p) => String(p.winner.id) !== loserId && String(p.loser.id) !== loserId),
      );
      setSelectedIdx(0);
      setSwapped(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error merging records.');
    } finally {
      setMerging(false);
    }
  };

  return (
    <div
      className="crm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Duplicate Resolution and Side-by-Side Merge"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="crm-modal" style={{ maxWidth: '48rem', width: 'min(48rem, 96vw)' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '0.875rem 1rem',
            borderBottom: '1px solid var(--ds-line)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <GitMerge size={16} style={{ color: 'var(--ds-brand)' }} />
            <strong style={{ fontSize: '0.9375rem' }}>
              Duplicate Hygiene · {objectSlug === 'company' ? 'Companies' : 'People'}
            </strong>
            <span className="crm-pill crm-mono">{candidates.length} pairs</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
            <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadCandidates()} disabled={loading}>
              <RefreshCw size={12} /> Rescan
            </button>
            <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={onClose} aria-label="Close duplicate resolver">
              <X size={15} />
            </button>
          </div>
        </div>

        <div style={{ padding: '1rem', display: 'grid', gap: '0.875rem', maxHeight: '76vh', overflowY: 'auto' }}>
          {errorMsg && <div className="crm-gate-callout">{errorMsg}</div>}
          {mergedCount > 0 && (
            <div
              className="crm-subtle-banner"
              style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <CheckCircle2 size={14} /> Merged {mergedCount} duplicate pair{mergedCount === 1 ? '' : 's'}. Links, timeline activities, and redirects moved atomically.
              </span>
            </div>
          )}

          {loading ? (
            <div className="crm-card" style={{ textAlign: 'center', padding: '1.5rem' }}>
              <span className="crm-muted">Scanning active records with Rust crm-kernel fuzzy dedupe...</span>
            </div>
          ) : candidates.length === 0 ? (
            <div className="crm-empty-card" style={{ padding: '1.75rem' }}>
              <CheckCircle2 size={24} style={{ color: 'var(--ds-success)' }} />
              <strong style={{ fontSize: '0.9375rem' }}>No duplicate candidates detected</strong>
              <p className="crm-muted" style={{ margin: 0, maxWidth: '28rem' }}>
                Every active {objectSlug === 'company' ? 'company' : 'person'} scored below the 65% similarity threshold.
              </p>
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                {candidates.map((pair, idx) => (
                  <button
                    key={`${String(pair.winner.id)}-${String(pair.loser.id)}`}
                    type="button"
                    className={`crm-btn crm-btn-sm ${idx === selectedIdx ? 'crm-btn-primary' : ''}`}
                    onClick={() => {
                      setSelectedIdx(idx);
                      setSwapped(false);
                    }}
                  >
                    <span>
                      {recordLabel(objectSlug, pair.winner)} ↔ {recordLabel(objectSlug, pair.loser)}
                    </span>
                    <span className="crm-mono" style={{ opacity: 0.85 }}>
                      {Math.round(pair.score_bps / 100)}%
                    </span>
                  </button>
                ))}
              </div>

              {activePair && winnerRec && loserRec && (
                <div className="crm-card" style={{ gap: '0.75rem' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <div style={{ display: 'grid', gap: '0.125rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <span className="crm-pill crm-pill-warn crm-mono">
                          {Math.round(activePair.score_bps / 100)}% · {activePair.match_band}
                        </span>
                        <span className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                          {activePair.reason}
                        </span>
                      </div>
                      <span className="crm-dim">
                        Pick winning field values below. Timeline activities, links, and portal URLs transfer to the Winner.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      onClick={() => setSwapped((s) => !s)}
                    >
                      <ArrowLeftRight size={12} /> Swap Winner
                    </button>
                  </div>

                  <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
                    <table className="crm-table">
                      <thead>
                        <tr>
                          <th>Field</th>
                          <th>
                            Winner (kept) · <span className="crm-mono">{String(winnerRec.id).slice(0, 8)}</span>
                          </th>
                          <th>
                            Duplicate (archived) · <span className="crm-mono">{String(loserRec.id).slice(0, 8)}</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {fields.map((f) => {
                          const wVal = displayVal(winnerRec[f.key], f.kind);
                          const lVal = displayVal(loserRec[f.key], f.kind);
                          const differs = String(winnerRec[f.key] ?? '') !== String(loserRec[f.key] ?? '');
                          const choice = fieldChoices[f.key] ?? 'winner';
                          return (
                            <tr key={f.key}>
                              <td style={{ fontWeight: 500 }}>{f.label}</td>
                              <td>
                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', cursor: differs ? 'pointer' : 'default' }}>
                                  {differs && (
                                    <input
                                      type="radio"
                                      name={`merge-${f.key}`}
                                      checked={choice === 'winner'}
                                      onChange={() => setFieldChoices((prev) => ({ ...prev, [f.key]: 'winner' }))}
                                    />
                                  )}
                                  <span className={wVal === 'Empty' ? 'crm-dim' : ''}>{wVal}</span>
                                </label>
                              </td>
                              <td>
                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', cursor: differs ? 'pointer' : 'default' }}>
                                  {differs && (
                                    <input
                                      type="radio"
                                      name={`merge-${f.key}`}
                                      checked={choice === 'loser'}
                                      onChange={() => setFieldChoices((prev) => ({ ...prev, [f.key]: 'loser' }))}
                                    />
                                  )}
                                  <span className={lVal === 'Empty' ? 'crm-dim' : ''}>{lVal}</span>
                                </label>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                    <button type="button" className="crm-btn crm-btn-sm" onClick={onClose}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="crm-btn crm-btn-primary crm-btn-sm"
                      disabled={merging}
                      onClick={() => void handleMerge()}
                    >
                      <GitMerge size={13} /> {merging ? 'Merging...' : 'Merge Losslessly'}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
