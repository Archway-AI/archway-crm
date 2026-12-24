'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRightLeft, Lock, ShieldCheck, X } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';

export interface DealTransferPipelineDialogProps {
  open: boolean;
  dealId: string;
  dealTitle: string;
  currentPipelineSlug: string;
  currentStageSlug: string;
  onClose: () => void;
  onTransferred: (result: { to_pipeline_slug: string; to_stage_slug: string }) => void;
}

interface StageGateSummary {
  required_fields: string[];
  required_link_roles: string[];
  requires_approval: boolean;
}

interface TransferStageOption {
  slug: string;
  name: string;
  position: number;
  probability_bps: number;
  stage_category: 'open' | 'won' | 'lost';
  rotting_days: number | null;
  stage_gate: StageGateSummary;
}

interface TransferPipelineOption {
  slug: string;
  name: string;
  currency: string;
  is_default: boolean;
  archived_at: string | null;
  stages: TransferStageOption[];
}

interface GateViolationItem {
  code?: string;
  field?: string | null;
  message: string;
}

interface TransferFeedback {
  kind: 'gate_violation' | 'approval_required' | 'error';
  message: string;
  violations: GateViolationItem[];
}

function parseGateSummary(raw: unknown): StageGateSummary {
  if (!raw || typeof raw !== 'object') {
    return { required_fields: [], required_link_roles: [], requires_approval: false };
  }
  const rec = raw as Record<string, unknown>;
  return {
    required_fields: Array.isArray(rec.required_fields)
      ? rec.required_fields.map((v) => String(v).trim()).filter(Boolean)
      : [],
    required_link_roles: Array.isArray(rec.required_link_roles)
      ? rec.required_link_roles.map((v) => String(v).trim()).filter(Boolean)
      : [],
    requires_approval: Boolean(rec.requires_approval),
  };
}

function parseActivePipelines(raw: unknown): TransferPipelineOption[] {
  if (!Array.isArray(raw)) return [];
  const out: TransferPipelineOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
    if (!slug) continue;
    if (rec.archived_at) continue;

    const rawStages = Array.isArray(rec.stages) ? rec.stages : [];
    const stages: TransferStageOption[] = [];
    for (let i = 0; i < rawStages.length; i += 1) {
      const s = rawStages[i];
      if (!s || typeof s !== 'object') continue;
      const sr = s as Record<string, unknown>;
      const sSlug = typeof sr.slug === 'string' ? sr.slug.trim() : '';
      if (!sSlug) continue;
      const cat =
        sr.stage_category === 'won' || sr.stage_category === 'lost' ? sr.stage_category : 'open';
      stages.push({
        slug: sSlug,
        name: typeof sr.name === 'string' && sr.name.trim() ? sr.name.trim() : formatHumanLabel(sSlug),
        position: Number.isFinite(Number(sr.position)) ? Number(sr.position) : i,
        probability_bps: Number.isFinite(Number(sr.probability_bps)) ? Number(sr.probability_bps) : 0,
        stage_category: cat,
        rotting_days: sr.rotting_days == null ? null : Number(sr.rotting_days),
        stage_gate: parseGateSummary(sr.stage_gate_json ?? sr.stage_gate),
      });
    }
    stages.sort((a, b) => a.position - b.position);

    out.push({
      slug,
      name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : formatHumanLabel(slug),
      currency: typeof rec.currency === 'string' ? rec.currency : 'USD',
      is_default: Boolean(rec.is_default),
      archived_at: null,
      stages,
    });
  }
  return out;
}

function parseTransferError(status: number, json: unknown): TransferFeedback {
  const rec = json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
  const errObj =
    rec?.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : null;
  const details =
    errObj?.details && typeof errObj.details === 'object'
      ? (errObj.details as Record<string, unknown>)
      : null;
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  const message =
    (typeof errObj?.message === 'string' && errObj.message.trim()) ||
    (typeof rec?.message === 'string' && rec.message.trim()) ||
    `Unable to transfer deal (${status}).`;

  const violations: GateViolationItem[] = [];
  if (Array.isArray(details?.violations)) {
    for (const v of details.violations) {
      if (!v || typeof v !== 'object') continue;
      const vr = v as Record<string, unknown>;
      if (typeof vr.message === 'string' && vr.message.trim()) {
        violations.push({
          code: typeof vr.code === 'string' ? vr.code : undefined,
          field: vr.field == null ? null : String(vr.field),
          message: vr.message,
        });
      }
    }
  }

  if (status === 403 || code === 'APPROVAL_REQUIRED' || Boolean(details?.requires_approval)) {
    return { kind: 'approval_required', message, violations };
  }
  if (status === 422 || code === 'VALIDATION_OR_STAGE_GATE_FAILED' || violations.length > 0) {
    return { kind: 'gate_violation', message, violations };
  }
  return { kind: 'error', message, violations };
}

function defaultStageSlugFor(pipeline: TransferPipelineOption | undefined): string {
  if (!pipeline || pipeline.stages.length === 0) return '';
  return (
    pipeline.stages.find((s) => s.stage_category === 'open')?.slug ?? pipeline.stages[0]!.slug
  );
}

export function DealTransferPipelineDialog({
  open,
  dealId,
  dealTitle,
  currentPipelineSlug,
  currentStageSlug,
  onClose,
  onTransferred,
}: DealTransferPipelineDialogProps) {
  const titleId = useId();
  const [pipelines, setPipelines] = useState<TransferPipelineOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [targetPipelineSlug, setTargetPipelineSlug] = useState('');
  const [targetStageSlug, setTargetStageSlug] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<TransferFeedback | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    setLoading(true);
    setSubmitting(false);
    setNotes('');
    setFeedback(null);

    const loadPipelines = async () => {
      try {
        const res = await fetch('/api/crm/pipelines', { cache: 'no-store' });
        const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (cancelled) return;

        if (!res.ok || json?.ok === false) {
          setPipelines([]);
          setFeedback(parseTransferError(res.status, json));
          return;
        }

        const active = parseActivePipelines(json?.pipelines);
        setPipelines(active);

        const preferredPipeline =
          active.find((p) => p.slug !== currentPipelineSlug) ??
          active.find((p) => p.slug === currentPipelineSlug) ??
          active[0];

        if (preferredPipeline) {
          setTargetPipelineSlug(preferredPipeline.slug);
          setTargetStageSlug(defaultStageSlugFor(preferredPipeline));
        } else {
          setTargetPipelineSlug('');
          setTargetStageSlug('');
        }
      } catch (err) {
        if (!cancelled) {
          setFeedback({
            kind: 'error',
            message: err instanceof Error ? err.message : 'Network error loading pipelines.',
            violations: [],
          });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadPipelines();
    return () => {
      cancelled = true;
    };
  }, [open, dealId, currentPipelineSlug, currentStageSlug]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  const selectedPipeline = useMemo(
    () => pipelines.find((p) => p.slug === targetPipelineSlug) ?? null,
    [pipelines, targetPipelineSlug],
  );

  const selectedStage = useMemo(
    () => selectedPipeline?.stages.find((s) => s.slug === targetStageSlug) ?? null,
    [selectedPipeline, targetStageSlug],
  );

  const currentPipeline = useMemo(
    () => pipelines.find((p) => p.slug === currentPipelineSlug) ?? null,
    [pipelines, currentPipelineSlug],
  );

  const currentStage = useMemo(
    () => currentPipeline?.stages.find((s) => s.slug === currentStageSlug) ?? null,
    [currentPipeline, currentStageSlug],
  );

  if (!open) return null;

  const isSameDestination =
    targetPipelineSlug === currentPipelineSlug && targetStageSlug === currentStageSlug;

  const canSubmit =
    !loading &&
    !submitting &&
    Boolean(targetPipelineSlug) &&
    Boolean(targetStageSlug) &&
    !isSameDestination;

  const handlePipelineChange = (nextSlug: string) => {
    setTargetPipelineSlug(nextSlug);
    setFeedback(null);
    const matched = pipelines.find((p) => p.slug === nextSlug);
    setTargetStageSlug(defaultStageSlugFor(matched));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;

    setSubmitting(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        pipeline_slug: targetPipelineSlug,
        stage_slug: targetStageSlug,
      };
      const trimmedNotes = notes.trim();
      if (trimmedNotes) {
        payload.notes = trimmedNotes;
      }

      const res = await fetch(
        `/api/crm/deals/${encodeURIComponent(dealId)}/transfer-pipeline`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || json?.ok === false) {
        setFeedback(parseTransferError(res.status, json));
        return;
      }

      const toPipeline =
        typeof json?.to_pipeline_slug === 'string' && json.to_pipeline_slug
          ? json.to_pipeline_slug
          : targetPipelineSlug;
      const toStage =
        typeof json?.to_stage_slug === 'string' && json.to_stage_slug
          ? json.to_stage_slug
          : targetStageSlug;

      onTransferred({ to_pipeline_slug: toPipeline, to_stage_slug: toStage });
      onClose();
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Network error transferring deal.',
        violations: [],
      });
    } finally {
      setSubmitting(false);
    }
  };

  const stageRequiresApproval =
    Boolean(selectedStage?.stage_gate.requires_approval) || selectedStage?.stage_category === 'won';
  const stageHasRequiredFields = (selectedStage?.stage_gate.required_fields.length ?? 0) > 0;
  const stageHasRequiredRoles = (selectedStage?.stage_gate.required_link_roles.length ?? 0) > 0;

  return (
    <div
      className="crm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="crm-modal"
        style={{
          maxHeight: '84vh',
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
        }}
      >
        {/* Modal Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '1.125rem 1.25rem',
            borderBottom: '1px solid var(--ds-line)',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0 }}>
            <h2
              id={titleId}
              style={{
                margin: 0,
                fontSize: '1rem',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.5rem',
              }}
            >
              <ArrowRightLeft size={16} style={{ color: 'var(--ds-brand)', flexShrink: 0 }} />
              Transfer Deal Pipeline
            </h2>
            <p
              className="crm-muted"
              style={{
                margin: 0,
                fontSize: '0.8125rem',
                overflowWrap: 'anywhere',
              }}
            >
              Move <strong style={{ color: 'var(--ds-foreground)' }}>{dealTitle}</strong> into another pipeline and stage under Stage-Gate enforcement.
            </p>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            disabled={submitting}
            aria-label="Close transfer dialog"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        {/* Form Body & Footer */}
        <form
          onSubmit={handleSubmit}
          style={{
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            flex: 1,
          }}
        >
          <div
            style={{
              padding: '1rem 1.25rem',
              display: 'grid',
              gap: '0.875rem',
              overflowY: 'auto',
              minWidth: 0,
            }}
          >
            {/* Current Pipeline / Stage Context */}
            <div className="crm-subtle-banner" style={{ justifyContent: 'flex-start', gap: '0.5rem' }}>
              <span className="crm-dim" style={{ fontWeight: 500 }}>Current:</span>
              <span className="crm-pill" style={{ fontSize: '0.75rem' }}>
                {currentPipeline?.name ?? formatHumanLabel(currentPipelineSlug)}
              </span>
              <span className="crm-dim">/</span>
              <span className="crm-pill crm-pill-brand" style={{ fontSize: '0.75rem' }}>
                {currentStage?.name ?? formatHumanLabel(currentStageSlug)}
              </span>
            </div>

            {/* Inline 422 Stage-Gate Violation or 403 Approval Notice */}
            {feedback && (
              <div
                className={
                  feedback.kind === 'approval_required' ? 'crm-approval-callout' : 'crm-gate-callout'
                }
                role="alert"
                style={{ fontSize: '0.8125rem' }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', minWidth: 0 }}>
                  {feedback.kind === 'approval_required' ? (
                    <Lock size={15} style={{ color: 'var(--ds-warning)', marginTop: '0.125rem', flexShrink: 0 }} />
                  ) : (
                    <AlertTriangle size={15} style={{ color: 'var(--ds-danger)', marginTop: '0.125rem', flexShrink: 0 }} />
                  )}
                  <div style={{ display: 'grid', gap: '0.3125rem', minWidth: 0 }}>
                    <span style={{ fontWeight: 600, color: 'var(--ds-foreground)' }}>
                      {feedback.kind === 'approval_required'
                        ? 'Action Ledger approval required'
                        : feedback.kind === 'gate_violation'
                          ? 'Stage-Gate Blueprint blocked this transfer'
                          : 'Transfer failed'}
                    </span>
                    <span style={{ color: 'var(--ds-foreground)', overflowWrap: 'anywhere' }}>
                      {feedback.message}
                    </span>
                    {feedback.violations.length > 0 && (
                      <ul style={{ margin: '0.125rem 0 0', paddingLeft: '1.125rem', display: 'grid', gap: '0.25rem' }}>
                        {feedback.violations.map((v, idx) => (
                          <li key={`${v.field ?? 'gate'}-${idx}`} style={{ color: 'var(--ds-foreground)' }}>
                            {v.field && (
                              <span className="crm-mono" style={{ fontWeight: 600, marginRight: '0.375rem' }}>
                                {formatHumanLabel(v.field)} ({v.field}):
                              </span>
                            )}
                            {v.message}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>
            )}

            {loading ? (
              <div style={{ display: 'grid', gap: '0.625rem' }}>
                <div className="crm-skeleton-bar" style={{ width: '100%', height: '2.25rem' }} />
                <div className="crm-skeleton-bar" style={{ width: '100%', height: '2.25rem' }} />
              </div>
            ) : pipelines.length === 0 ? (
              <div className="crm-subtle-banner">
                No active pipelines available for transfer.
              </div>
            ) : (
              <>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))',
                    gap: '0.75rem',
                    minWidth: 0,
                  }}
                >
                  <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
                    <span>Target pipeline</span>
                    <select
                      aria-label="Target pipeline"
                      className="crm-select"
                      style={{ width: '100%', minWidth: 0 }}
                      disabled={submitting}
                      value={targetPipelineSlug}
                      onChange={(e) => handlePipelineChange(e.target.value)}
                    >
                      {pipelines.map((p) => (
                        <option key={p.slug} value={p.slug}>
                          {p.name} ({p.currency})
                          {p.slug === currentPipelineSlug ? ' · Current' : ''}
                          {p.is_default ? ' · Default' : ''}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
                    <span>Target stage</span>
                    <select
                      aria-label="Target stage"
                      className="crm-select"
                      style={{ width: '100%', minWidth: 0 }}
                      disabled={submitting || !selectedPipeline || selectedPipeline.stages.length === 0}
                      value={targetStageSlug}
                      onChange={(e) => {
                        setTargetStageSlug(e.target.value);
                        setFeedback(null);
                      }}
                    >
                      {(selectedPipeline?.stages ?? []).map((st) => {
                        const gateParts: string[] = [];
                        if (st.stage_gate.requires_approval || st.stage_category === 'won') {
                          gateParts.push('Approval');
                        }
                        if (st.stage_gate.required_fields.length > 0) {
                          gateParts.push(
                            `${st.stage_gate.required_fields.length} ${
                              st.stage_gate.required_fields.length === 1 ? 'field' : 'fields'
                            }`,
                          );
                        }
                        const gateSuffix = gateParts.length > 0 ? ` · ${gateParts.join(', ')}` : '';
                        return (
                          <option key={st.slug} value={st.slug}>
                            {st.name} · {formatHumanLabel(st.stage_category)} · {Math.round(st.probability_bps / 100)}%
                            {gateSuffix}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                </div>

                {/* Selected Stage Metadata & Stage-Gate Badges */}
                {selectedStage && (
                  <div
                    style={{
                      padding: '0.75rem 0.875rem',
                      border: '1px solid var(--ds-line)',
                      borderRadius: 'var(--ds-radius-md)',
                      backgroundColor: 'var(--ds-subtle)',
                      display: 'grid',
                      gap: '0.5rem',
                      minWidth: 0,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.375rem',
                      }}
                    >
                      <span style={{ fontSize: '0.8125rem', fontWeight: 600, color: 'var(--ds-foreground)' }}>
                        {selectedStage.name}
                      </span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                        <span
                          className={
                            selectedStage.stage_category === 'won'
                              ? 'crm-pill crm-pill-ok'
                              : selectedStage.stage_category === 'lost'
                                ? 'crm-pill crm-pill-danger'
                                : 'crm-pill'
                          }
                          style={{ fontSize: '0.6875rem' }}
                        >
                          {formatHumanLabel(selectedStage.stage_category)}
                        </span>
                        <span className="crm-pill crm-num" style={{ fontSize: '0.6875rem' }}>
                          {Math.round(selectedStage.probability_bps / 100)}% win prob
                        </span>
                        {stageRequiresApproval && (
                          <span className="crm-pill crm-pill-warn" style={{ fontSize: '0.6875rem' }}>
                            <Lock size={10} />
                            {selectedStage.stage_gate.requires_approval ? 'Approval gate' : 'Approval (Closed Won)'}
                          </span>
                        )}
                        {stageHasRequiredFields && (
                          <span className="crm-pill crm-pill-brand" style={{ fontSize: '0.6875rem' }}>
                            <ShieldCheck size={10} />
                            {selectedStage.stage_gate.required_fields.length} required{' '}
                            {selectedStage.stage_gate.required_fields.length === 1 ? 'field' : 'fields'}
                          </span>
                        )}
                        {stageHasRequiredRoles && (
                          <span className="crm-pill" style={{ fontSize: '0.6875rem' }}>
                            {selectedStage.stage_gate.required_link_roles.length} required{' '}
                            {selectedStage.stage_gate.required_link_roles.length === 1 ? 'role' : 'roles'}
                          </span>
                        )}
                      </div>
                    </div>

                    {(stageHasRequiredFields || stageHasRequiredRoles) && (
                      <div className="crm-dim" style={{ display: 'grid', gap: '0.25rem', overflowWrap: 'anywhere' }}>
                        {stageHasRequiredFields && (
                          <span>
                            Required fields:{' '}
                            <span className="crm-mono" style={{ color: 'var(--ds-foreground)' }}>
                              {selectedStage.stage_gate.required_fields.join(', ')}
                            </span>
                          </span>
                        )}
                        {stageHasRequiredRoles && (
                          <span>
                            Required committee roles:{' '}
                            <span className="crm-mono" style={{ color: 'var(--ds-foreground)' }}>
                              {selectedStage.stage_gate.required_link_roles.join(', ')}
                            </span>
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
                  <span>Transfer reason note (optional)</span>
                  <textarea
                    className="crm-textarea"
                    style={{ width: '100%', minWidth: 0, minHeight: '4.25rem' }}
                    maxLength={1000}
                    disabled={submitting}
                    placeholder="Optional handoff context logged to the deal timeline and audit trail..."
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </label>

                {isSameDestination && (
                  <p className="crm-dim" style={{ margin: 0 }}>
                    Select a different pipeline or stage to transfer this deal.
                  </p>
                )}
              </>
            )}
          </div>

          <div
            className="crm-cmd-footer"
            style={{
              padding: '0.875rem 1.25rem',
              flexWrap: 'wrap',
              gap: '0.5rem',
              flexShrink: 0,
            }}
          >
            <span className="crm-dim">
              Evaluated by <span className="crm-mono">crm-kernel</span> Stage-Gate rules
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={submitting}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="crm-btn crm-btn-primary crm-btn-sm"
                disabled={!canSubmit}
              >
                <ArrowRightLeft size={13} />
                {submitting ? 'Transferring...' : 'Transfer deal'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
