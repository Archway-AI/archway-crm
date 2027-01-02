'use client';

import { useDirectoryAccess } from './TitleTools';

import { DirectoryTask } from './DirectoryTask';
import { CrmSelect } from './CrmSelect';
import { useDraftNavigation } from '@/lib/draft-navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, History, RotateCcw } from 'lucide-react';
import { formatCurrencyCents, formatShortDate, formatHumanLabel, recordOwnerLabel } from '@/lib/format';
import { Disclosure, Button, EmptyState, DataTable, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@archwayai/ui/ui';
import { executeUndoMerge } from './MergeHistoryDrawer';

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
  { key: 'name', label: 'Company name' },
  { key: 'domain_norm', label: 'Website' },
  { key: 'industry', label: 'Industry' },
  { key: 'arr_cents', label: 'Yearly revenue', kind: 'money' },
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

export function distinctRecords(first: unknown, second: unknown) {
  return typeof first === 'string' && !!first.trim() && typeof second === 'string' &&
    !!second.trim() && first.trim().toLowerCase() !== second.trim().toLowerCase();
}

export interface MergeApiErrorShape {
  code?: string;
  message?: string;
  details?: {
    blocking_quotes?: Array<{ id?: string; version_num?: number; status?: string; has_active_buyer_room?: boolean; has_pending_signers?: boolean }>;
    blocking_subscriptions?: Array<{ id?: string; plan_name?: string; status?: string }>;
    active_buyer_room_token_ids?: string[];
  };
}

export function formatMergeErrorMessage(status: number, error?: MergeApiErrorShape | null): string {
  if (status === 409 && error?.code === 'MERGE_COMMERCIAL_DEPENDENCY') {
    const quotes = Array.isArray(error.details?.blocking_quotes) ? error.details!.blocking_quotes : [];
    const subs = Array.isArray(error.details?.blocking_subscriptions) ? error.details!.blocking_subscriptions : [];
    const directRooms = Array.isArray(error.details?.active_buyer_room_token_ids)
      ? error.details!.active_buyer_room_token_ids.length
      : 0;
    const summaryParts: string[] = [];
    if (quotes.length > 0) {
      const statuses = [...new Set(quotes.map((q) => q.status).filter(Boolean))].join('/');
      summaryParts.push(
        `${quotes.length} blocking quote${quotes.length === 1 ? '' : 's'}${statuses ? ` (${statuses})` : ''}`,
      );
    }
    const activeRooms = quotes.filter((q) => q.has_active_buyer_room).length + directRooms;
    if (activeRooms > 0) {
      summaryParts.push(`${activeRooms} active buyer room${activeRooms === 1 ? '' : 's'}`);
    }
    if (subs.length > 0) {
      summaryParts.push(`${subs.length} linked subscription${subs.length === 1 ? '' : 's'}`);
    }
    if (summaryParts.length > 0) {
      return `Merge blocked due to commercial dependencies on the archived deal (${summaryParts.join(', ')}). Keep that deal as the survivor, or void/resolve its active quotes, buyer rooms, and subscriptions before merging.`;
    }
    return (
      error.message ??
      'Merge blocked: the deal being archived has active quotes, buyer rooms, or linked subscriptions. Swap which deal is kept or resolve those dependencies first.'
    );
  }
  return error?.message ?? `Merge failed (${status}).`;
}

function displayVal(val: unknown, kind: FieldSpec['kind'], currency: unknown): string {
  if (val === null || val === undefined || String(val).trim() === '') return 'Empty';
  if (kind === 'money') return formatCurrencyCents(Number(val), String(currency ?? ''));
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
  onUndone,
  onOpenHistory,
}: {
  open: boolean;
  objectSlug: string;
  onClose: () => void;
  onMerged: (winnerId: string, loserId: string, winningFields: Record<string, unknown>, mergeId?: string) => void;
  onUndone?: (mergeId: string) => void;
  onOpenHistory?: () => void;
}) {
  const access = useDirectoryAccess();
  const [candidates, setCandidates] = useState<DuplicateCandidatePair[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [swapped, setSwapped] = useState(false);
  const [fieldChoices, setFieldChoices] = useState<Record<string, 'winner' | 'loser'>>({});
  const [merging, setMerging] = useState(false);
  const [reviewMerge, setReviewMerge] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [mergedCount, setMergedCount] = useState(0);
  const [lastMerge, setLastMerge] = useState<{
    mergeId: string;
    winnerLabel: string;
    loserLabel: string;
  } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoConflict, setUndoConflict] = useState<string | null>(null);
  const [undoNotice, setUndoNotice] = useState<string | null>(null);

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
    setLastMerge(null);
    setUndoConflict(null);
    setUndoNotice(null);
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
    if (!winnerRec || !loserRec || merging) return;
    const defaults: Record<string, 'winner' | 'loser'> = {};
    for (const f of fields) {
      const wEmpty = winnerRec[f.key] === null || winnerRec[f.key] === undefined || String(winnerRec[f.key]).trim() === '';
      const lEmpty = loserRec[f.key] === null || loserRec[f.key] === undefined || String(loserRec[f.key]).trim() === '';
      defaults[f.key] = wEmpty && !lEmpty ? 'loser' : 'winner';
    }
    setFieldChoices(defaults);
  }, [fields, loserRec, winnerRec]);

  const [changed, setChanged] = useState(false);
  useDraftNavigation(open && changed);
  if (!open) return null;
  const leave = () => {
    if (merging || (changed && !window.confirm('Discard your field choices?'))) return false;
    setChanged(false);
    return true;
  };
  const close = () => { if (leave()) onClose(); };

  const handleMerge = async () => {
    if (!access.canWrite() || !winnerRec || !loserRec) return;
    if (!distinctRecords(winnerRec.id, loserRec.id)) {
      setErrorMsg('Choose two different records to merge.');
      setReviewMerge(false);
      return;
    }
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
      const json = (await res.json()) as {
        ok?: boolean;
        merge_id?: string;
        undoable?: boolean;
        winnerId?: string;
        loserId?: string;
        redirectRecorded?: boolean;
        error?: MergeApiErrorShape;
      };
      if (!res.ok || !json.ok || json.winnerId !== winnerId || json.loserId !== loserId || !json.redirectRecorded) {
        setErrorMsg(formatMergeErrorMessage(res.status, json.error));
        return;
      }
      // Keep the local owner label paired with the selected assignment after confirmation.
      const displayFields = 'owner_id' in winningFields
        ? { ...winningFields, owner_name: loserRec.owner_name ?? null }
        : winningFields;
      const mergeId = typeof json.merge_id === 'string' ? json.merge_id : undefined;
      onMerged(winnerId, loserId, displayFields, mergeId);
      setReviewMerge(false);
      setMergedCount((c) => c + 1);
      setUndoConflict(null);
      setUndoNotice(null);
      if (mergeId) {
        setLastMerge({
          mergeId,
          winnerLabel: recordLabel(objectSlug, winnerRec),
          loserLabel: recordLabel(objectSlug, loserRec),
        });
      }
      setChanged(false);
      setCandidates(prev => prev.filter(pair => String(pair.winner.id) !== loserId && String(pair.loser.id) !== loserId)
        .map(pair => ({
          ...pair,
          winner: pair.winner.id === winnerId ? {...pair.winner, ...displayFields} : pair.winner,
          loser: pair.loser.id === winnerId ? {...pair.loser, ...displayFields} : pair.loser,
        })));
      setSelectedIdx(0);
      setSwapped(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error merging records.');
    } finally {
      setMerging(false);
    }
  };

  const score = activePair ? Math.round(activePair.score_bps / 100) : 0;
  const suffix = ` (${score}%)`;
  const matchEvidence = activePair && (
    <p className="crm-help">
      {score}% match · {formatHumanLabel(activePair.match_band)}
      {' · '}{activePair.reason.endsWith(suffix) ? activePair.reason.slice(0, -suffix.length) : activePair.reason}
    </p>
  );

  function skipPair() {
    if (!leave()) return;
    if (candidates.length <= 1) return onClose();
    setCandidates(current => current.filter((_, index) => index !== selectedIdx));
    setSelectedIdx(Math.min(selectedIdx, candidates.length - 2));
    setSwapped(false);
    setErrorMsg(null);
  }

  function pickPair(idx: number) {
    if (idx === selectedIdx || !leave()) return;
    setSelectedIdx(idx);
    setSwapped(false);
  }
  const handleQuickUndo = async (force = false) => {
    if (!lastMerge || undoBusy) return;
    setUndoBusy(true);
    setErrorMsg(null);
    if (!force) setUndoConflict(null);
    const out = await executeUndoMerge(lastMerge.mergeId, { force });
    setUndoBusy(false);
    if (out.conflict) {
      setUndoConflict(
        out.error ?? 'Kept record was modified after the merge. Use Force undo to restore both records.',
      );
      return;
    }
    if (!out.ok) {
      setErrorMsg(out.error ?? 'Could not undo merge.');
      return;
    }
    const undoneId = lastMerge.mergeId;
    setLastMerge(null);
    setUndoConflict(null);
    setUndoNotice('Merge undone. Both records were restored while preserving withdrawn consent and suppressions.');
    onUndone?.(undoneId);
    void loadCandidates();
  };

  return (
    <DirectoryTask objectSlug={objectSlug} title={'Possible duplicates'} busy={merging} onClose={close}
      actions={
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          {onOpenHistory && (
            <Button variant="secondary" onClick={onOpenHistory} disabled={merging}>
              <History size={13} /> Merge history
            </Button>
          )}
          <Button variant="secondary" onClick={() => { if (leave()) void loadCandidates(); }} disabled={merging || loading}>Look again</Button>
        </div>
      }>
        <span className="crm-dim">The one you keep gets the history and links of both. The other record is archived.</span>
        <div style={{ display: 'grid', gap: '0.875rem', gridTemplateColumns: 'minmax(0,1fr)' }}>
          {errorMsg && <div className="crm-gate-callout" role="alert">{errorMsg}</div>}
          {undoNotice && (
            <div
              className="crm-subtle-banner"
              role="status"
              style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
            >
              {undoNotice}
            </div>
          )}
          {lastMerge && (
            <div
              className="crm-subtle-banner"
              role="status"
              style={{
                backgroundColor: 'var(--ds-success-soft)',
                color: 'var(--ds-success)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                flexWrap: 'wrap',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <CheckCircle2 size={14} /> Merged — {lastMerge.loserLabel} into {lastMerge.winnerLabel}.
              </span>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={undoBusy}
                  onClick={() => void handleQuickUndo(false)}
                >
                  <RotateCcw size={13} /> {undoBusy ? 'Undoing…' : 'Undo'}
                </Button>
                {onOpenHistory && (
                  <Button type="button" variant="ghost" size="sm" onClick={onOpenHistory}>
                    History
                  </Button>
                )}
              </div>
            </div>
          )}
          {undoConflict && lastMerge && (
            <div className="crm-gate-callout" role="alert" style={{ display: 'grid', gap: '0.5rem' }}>
              <span>{undoConflict}</span>
              <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>
                Withdrawn email consent and email suppressions are preserved on undo.
              </span>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  disabled={undoBusy}
                  onClick={() => void handleQuickUndo(true)}
                >
                  {undoBusy ? 'Forcing undo…' : 'Force undo'}
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => setUndoConflict(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {mergedCount > 0 && !lastMerge && (
            <div
              className="crm-subtle-banner"
              style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <CheckCircle2 size={14} /> Merged {mergedCount} duplicate pair{mergedCount === 1 ? '' : 's'}. Both histories now belong to the kept record.
              </span>
            </div>
          )}

          {loading ? (
            <DataTable<never> label="Duplicate candidates" rows={[]} columns={[]} rowId={() => ''} state="loading"/>
          ) : errorMsg && !candidates.length ? null : candidates.length === 0 ? (
            <EmptyState icon={<CheckCircle2/>} title="No duplicate candidates detected"
              description={`Every active ${objectSlug === 'company' ? 'company' : 'person'} scored below the 65% similarity threshold.`}/>
          ) : (
            <>


              {activePair && winnerRec && loserRec && matchEvidence}
              {activePair && winnerRec && loserRec && (
                  <div className="crm-work-table">
                    <div className="crm-merge-fields">
                      <table className="crm-table crm-merge-table">
                        <thead>
                          <tr>
                            <th style={{ width: '24%' }}>Field</th>
                            <th style={{width:'31%'}}>Keep this one, made {winnerRec.created_at ? formatShortDate(String(winnerRec.created_at)) : 'Not known'}</th>
                            <th style={{width:'31%'}}>Archive this one, made {loserRec.created_at ? formatShortDate(String(loserRec.created_at)) : 'Not known'}</th>
                            <th aria-label="Difference" />
                          </tr>
                        </thead>
                        <tbody>
                          {fields.map((f) => {
                            const wVal = f.key === 'owner_id' ? recordOwnerLabel(winnerRec.owner_id, winnerRec.owner_name) : displayVal(winnerRec[f.key], f.kind, winnerRec.currency);
                            const lVal = f.key === 'owner_id' ? recordOwnerLabel(loserRec.owner_id, loserRec.owner_name) : displayVal(loserRec[f.key], f.kind, loserRec.currency);
                            const differs = String(winnerRec[f.key] ?? '') !== String(loserRec[f.key] ?? '');
                            const choice = fieldChoices[f.key] ?? 'winner';
                            return (
                              <tr key={f.key}>
                                <td style={{ fontWeight: 400, whiteSpace: 'nowrap' }}>
                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                                    {f.label}
                                  </span>
                                </td>
                                <td>
                                  <label
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'flex-start',
                                      gap: '0.5rem',
                                      width: '100%',
                                      cursor: 'pointer',
                                    }}
                                  >
                                      <input
                                        type="radio"
                                        name={`merge-${f.key}`}
                                        checked={choice === 'winner'}
                                        onChange={() => { setChanged(true); setFieldChoices(prev => ({ ...prev, [f.key]: 'winner' })); }}
                                      />
                                    {wVal}
                                  </label>
                                </td>
                                <td>
                                  <label
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'flex-start',
                                      gap: '0.5rem',
                                      width: '100%',
                                      cursor: 'pointer',
                                    }}
                                  >
                                      <input
                                        type="radio"
                                        name={`merge-${f.key}`}
                                        checked={choice === 'loser'}
                                        onChange={() => { setChanged(true); setFieldChoices(prev => ({ ...prev, [f.key]: 'loser' })); }}
                                      />
                                    {lVal}
                                  </label>
                                </td>
                                <td style={{textAlign:"right"}}>{differs && <span className="crm-state" data-tone="warn">Differs</span>}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div className="crm-runs">
                      {candidates.length > 1 && <div className="crm-panel-buttons">
            <button type="button" className="crm-btn" disabled={merging || !selectedIdx} onClick={()=>pickPair(selectedIdx-1)}>Back</button>
            <CrmSelect ariaLabel="Pair" value={String(selectedIdx)} disabled={merging}
              options={candidates.map((pair,i)=>({value:String(i),label:`${i+1} of ${candidates.length}${candidates.length===25?'+':''} pairs`,
                hint:recordLabel(objectSlug,pair.winner)+' / '+recordLabel(objectSlug,pair.loser)}))}
              onChange={v=>pickPair(Number(v))} />
            <button type="button" className="crm-btn" disabled={merging || selectedIdx>=candidates.length-1} onClick={()=>pickPair(selectedIdx+1)}>Next</button>
                      </div>}
                    </div>
        <div
          className="crm-section-head"
          style={{ padding: '0.875rem 1.25rem', flexWrap: 'wrap', gap: '0.625rem', flexShrink: 0 }}
        >
          {activePair && (
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={merging} onClick={() => {
                          setSwapped(value => !value);
                          setFieldChoices(choices => Object.fromEntries(Object.entries(choices).map(([key, value]) =>
                            [key, value === 'winner' ? 'loser' : 'winner'])));
                          setChanged(true);
                        }}
                      >
                         Swap which one is kept
                      </button>
          )}
          <div style={{ display: 'flex', alignItems: 'center', flexWrap:'wrap', gap: '0.5rem' }}>
            <span className="text-[13px] text-ds-muted">Reversible merge with 1-click undo snapshot.</span>
            <button type="button" className="crm-btn crm-btn-sm" onClick={skipPair} disabled={merging || loading}>
              {activePair ? 'Not now' : 'Close'}
            </button>
            {activePair && winnerRec && loserRec && (
              <Button
                type="button"
                variant="ink"
                disabled={merging || loading || !distinctRecords(winnerRec.id, loserRec.id)}
                onClick={() => {setErrorMsg(null); setReviewMerge(true);}}
              >
                 {merging ? 'Merging...' : 'Merge'}
              </Button>
            )}
          </div>
        </div>
                  </div>
              )}
            </>
          )}
        </div>
        <Dialog open={reviewMerge} onOpenChange={open => {if (!merging) setReviewMerge(open);}}>
          <DialogContent onEscapeKeyDown={event => event.stopPropagation()}>
            {access.recovery}
            <DialogTitle> {winnerRec && loserRec ? `Merge ${recordLabel(objectSlug, loserRec)} into ${recordLabel(objectSlug, winnerRec)}?` : 'Merge these records?'}</DialogTitle>
            <DialogDescription>
              {winnerRec ? recordLabel(objectSlug, winnerRec) : 'The record you keep'} keeps the history and links. The other record is archived, and a full snapshot is saved so you can undo this merge in one click.
            </DialogDescription>
            {matchEvidence}
            {winnerRec && loserRec && <dl className="crm-plain-facts">
              <dt>Keep</dt><dd>{recordLabel(objectSlug, winnerRec)}</dd>
              <dt>Merge into it</dt><dd>{recordLabel(objectSlug, loserRec)}</dd>
            </dl>}
            {winnerRec && loserRec && <Disclosure summary="For developers">{String(winnerRec.id)} / {String(loserRec.id)}</Disclosure>}
            {errorMsg && <p role="alert">{errorMsg}</p>}
            <DialogFooter>
              <Button variant="secondary" disabled={merging} onClick={() => setReviewMerge(false)}>Cancel</Button>
              <Button variant="danger" disabled={access.paused || merging} onClick={() => void handleMerge()}>
                {merging ? 'Merging…' : 'Merge records'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
    </DirectoryTask>
  );
}
