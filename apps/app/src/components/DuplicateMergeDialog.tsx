'use client';

import { ownerDisplay } from '@/lib/owner-display';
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
  kind?: 'text' | 'money' | 'enum' | 'mono';
}

const COMPANY_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Company Name' },
  { key: 'domain_norm', label: 'Domain', kind: 'mono' },
  { key: 'industry', label: 'Industry' },
  { key: 'arr_cents', label: 'ARR', kind: 'money' },
  { key: 'lifecycle_stage', label: 'Lifecycle', kind: 'enum' },
  { key: 'owner_id', label: 'Owner' },
];

const PERSON_FIELDS: FieldSpec[] = [
  { key: 'first_name', label: 'First Name' },
  { key: 'last_name', label: 'Last Name' },
  { key: 'title', label: 'Title' },
  { key: 'primary_email_norm', label: 'Email', kind: 'mono' },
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
      <div
        className="crm-modal"
        style={{
          maxWidth: '50rem',
          width: 'min(50rem, 96vw)',
          maxHeight: '86vh',
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '1rem 1.25rem',
            borderBottom: '1px solid var(--ds-line)',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <GitMerge size={16} style={{ color: 'var(--ds-brand)' }} />
            <strong style={{ fontSize: '0.9375rem' }}>
              Duplicate Hygiene ({objectSlug === 'company' ? 'Companies' : 'People'})
            </strong>
            <span className="crm-pill crm-num">
              {candidates.length} {candidates.length === 1 ? 'pair' : 'pairs'}
            </span>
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

        <div style={{ padding: '1rem 1.25rem', display: 'grid', gap: '0.875rem', overflowY: 'auto', minWidth: 0 }}>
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
              <span className="crm-muted">Scanning active records for duplicates...</span>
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
                    <span className="crm-num" style={{ opacity: 0.85 }}>
                      {Math.round(pair.score_bps / 100)}%
                    </span>
                  </button>
                ))}
              </div>

              {activePair && winnerRec && loserRec && (() => {
                const differingCount = fields.filter(
                  (f) => String(winnerRec[f.key] ?? '') !== String(loserRec[f.key] ?? ''),
                ).length;
                const overrideCount = fields.filter(
                  (f) =>
                    String(winnerRec[f.key] ?? '') !== String(loserRec[f.key] ?? '') &&
                    fieldChoices[f.key] === 'loser',
                ).length;

                return (
                  <div className="crm-card" style={{ gap: '0.75rem' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <div style={{ display: 'grid', gap: '0.1875rem' }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                          <span className="crm-pill crm-pill-warn crm-num">
                            <span className="crm-pill-dot" />
                            {Math.round(activePair.score_bps / 100)}%, {formatHumanLabel(activePair.match_band)}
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
                            <th style={{ width: '24%' }}>Field</th>
                            <th style={{ width: '38%' }}>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                                <span className="crm-pill crm-pill-ok" style={{ fontSize: '0.6875rem' }}>Winner</span>
                                <span>Kept</span>
                                <span className="crm-mono crm-dim">{String(winnerRec.id).slice(0, 8)}</span>
                              </span>
                            </th>
                            <th style={{ width: '38%' }}>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                                <span className="crm-pill crm-pill-warn" style={{ fontSize: '0.6875rem' }}>Duplicate</span>
                                <span>Archived</span>
                                <span className="crm-mono crm-dim">{String(loserRec.id).slice(0, 8)}</span>
                              </span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {fields.map((f) => {
                            const wVal = f.key === 'owner_id' ? ownerDisplay(winnerRec).label : displayVal(winnerRec[f.key], f.kind);
                            const lVal = f.key === 'owner_id' ? ownerDisplay(loserRec).label : displayVal(loserRec[f.key], f.kind);
                            const differs = String(winnerRec[f.key] ?? '') !== String(loserRec[f.key] ?? '');
                            const choice = fieldChoices[f.key] ?? 'winner';
                            const isMoney = f.kind === 'money';
                            const isEnum = f.kind === 'enum';
                            const isMono = f.kind === 'mono';
                            const valueClass = (val: string) =>
                              val === 'Empty'
                                ? 'crm-dim'
                                : isMoney
                                  ? 'crm-num'
                                  : isMono
                                    ? 'crm-mono'
                                    : '';

                            const renderValue = (val: string, chosen: boolean) => {
                              if (val === 'Empty') {
                                return <span className="crm-dim">Empty</span>;
                              }
                              if (isEnum) {
                                return <span className="crm-pill">{val}</span>;
                              }
                              return (
                                <span
                                  className={valueClass(val)}
                                  style={{
                                    fontWeight: chosen && differs ? 600 : 400,
                                    fontSize: isMono ? '0.75rem' : undefined,
                                    whiteSpace: isMoney ? 'nowrap' : undefined,
                                  }}
                                >
                                  {val}
                                </span>
                              );
                            };

                            const selectedTint = 'color-mix(in srgb, var(--ds-brand) 6%, var(--ds-card))';

                            return (
                              <tr key={f.key}>
                                <td style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>
                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                                    {f.label}
                                    {differs && (
                                      <span className="crm-pill crm-pill-brand" style={{ fontSize: '0.6875rem', padding: '0 0.375rem' }}>
                                        Diff
                                      </span>
                                    )}
                                  </span>
                                </td>
                                <td
                                  style={{
                                    backgroundColor: differs && choice === 'winner' ? selectedTint : undefined,
                                  }}
                                >
                                  <label
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: isMoney ? 'space-between' : 'flex-start',
                                      gap: '0.5rem',
                                      width: '100%',
                                      cursor: differs ? 'pointer' : 'default',
                                    }}
                                  >
                                    {differs ? (
                                      <input
                                        type="radio"
                                        name={`merge-${f.key}`}
                                        checked={choice === 'winner'}
                                        onChange={() => setFieldChoices((prev) => ({ ...prev, [f.key]: 'winner' }))}
                                      />
                                    ) : isMoney ? (
                                      <span />
                                    ) : null}
                                    {renderValue(wVal, choice === 'winner')}
                                  </label>
                                </td>
                                <td
                                  style={{
                                    backgroundColor: differs && choice === 'loser' ? selectedTint : undefined,
                                  }}
                                >
                                  <label
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: isMoney ? 'space-between' : 'flex-start',
                                      gap: '0.5rem',
                                      width: '100%',
                                      cursor: differs ? 'pointer' : 'default',
                                    }}
                                  >
                                    {differs ? (
                                      <input
                                        type="radio"
                                        name={`merge-${f.key}`}
                                        checked={choice === 'loser'}
                                        onChange={() => setFieldChoices((prev) => ({ ...prev, [f.key]: 'loser' }))}
                                      />
                                    ) : isMoney ? (
                                      <span />
                                    ) : null}
                                    {renderValue(lVal, choice === 'loser')}
                                  </label>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      <div className="crm-table-footer">
                        <span className="crm-num">
                          {differingCount} differing {differingCount === 1 ? 'field' : 'fields'}
                        </span>
                        <span className="crm-num">
                          {overrideCount > 0
                            ? `${overrideCount} field ${overrideCount === 1 ? 'override' : 'overrides'} from duplicate`
                            : 'Keeping all winner fields'}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </>
          )}
        </div>

        <div
          className="crm-cmd-footer"
          style={{ padding: '0.875rem 1.25rem', flexWrap: 'wrap', gap: '0.625rem', flexShrink: 0 }}
        >
          <span>Merges preserve redirects, links, activities, and audit history atomically.</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <button type="button" className="crm-btn crm-btn-sm" onClick={onClose} disabled={merging}>
              {activePair ? 'Cancel' : 'Close'}
            </button>
            {activePair && winnerRec && loserRec && (
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                disabled={merging}
                onClick={() => void handleMerge()}
              >
                <GitMerge size={13} /> {merging ? 'Merging...' : 'Merge Losslessly'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
