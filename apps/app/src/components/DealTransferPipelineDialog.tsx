'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, Lock, ShieldCheck } from 'lucide-react';
import { RecordPanel } from './RecordPanel';
import { formatHumanLabel } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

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

  const pipelineSelectOptions = useMemo<CrmSelectOption[]>(
    () =>
      pipelines.map((p) => ({
        value: p.slug,
        label: p.name,
        hint: [p.currency, p.slug === currentPipelineSlug && 'Current', p.is_default && 'Default'].filter(Boolean).join(' · '),
      })),
    [pipelines, currentPipelineSlug],
  );

  const stageSelectOptions = useMemo<CrmSelectOption[]>(
    () =>
      (selectedPipeline?.stages ?? []).map((st) => {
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
        return {
          value: st.slug,
          label: st.name,
          hint: `${formatHumanLabel(st.stage_category)} · ${Math.round(st.probability_bps / 100)}%${gateSuffix}`,
        };
      }),
    [selectedPipeline],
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

      if (json?.ok !== true || json.to_pipeline_slug !== targetPipelineSlug || json.to_stage_slug !== targetStageSlug) {
        setFeedback({kind:'error', message:'Transfer unconfirmed. Check the deal before trying again.', violations:[]});
        return;
      }
      onTransferred({to_pipeline_slug: targetPipelineSlug, to_stage_slug: targetStageSlug});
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
    <RecordPanel title="Transfer deal" submit="Transfer deal" busy={submitting}
      blocked={!canSubmit} onSubmit={handleSubmit} onClose={onClose}>
            <dl className="crm-plain-facts">
              <dt>Deal</dt><dd style={{overflowWrap:"anywhere"}}>{dealTitle}</dd>
              <dt>Current pipeline</dt><dd>{currentPipeline?.name || 'Name unavailable'}</dd>
              <dt>Stage</dt><dd>{currentStage?.name || 'Name unavailable'}</dd>
            </dl>

            {/* Inline 422 Stage-Gate Violation or 403 Approval Notice */}
            {feedback && (
              <div
                className="crm-runs"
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
                          ? 'The destination requires more information'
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
                                {formatHumanLabel(v.field)} ·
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
                    gridTemplateColumns: 'minmax(0, 1fr)',
                    gap: '0.75rem',
                    minWidth: 0,
                  }}
                >
                  <div className="crm-form-field">
                    <label htmlFor={`${titleId}-pipeline`} className="crm-form-label">Move to</label>
                    <CrmSelect
                      id={`${titleId}-pipeline`}
                      ariaLabel="Target pipeline"
                      disabled={submitting}
                      value={targetPipelineSlug}
                      options={pipelineSelectOptions}
                      onChange={handlePipelineChange}
                      style={{ width: '100%' }}
                    />
                  </div>

                  <div className="crm-form-field">
                    <label htmlFor={`${titleId}-stage`} className="crm-form-label">Stage</label>
                    <CrmSelect
                      id={`${titleId}-stage`}
                      ariaLabel="Target stage"
                      disabled={submitting || !selectedPipeline || selectedPipeline.stages.length === 0}
                      value={targetStageSlug}
                      options={stageSelectOptions}
                      onChange={(nextStage) => {
                        setTargetStageSlug(nextStage);
                        setFeedback(null);
                      }}
                      style={{ width: '100%' }}
                    />
                  </div>
                </div>

                <div className="crm-form-field">
                  <label htmlFor={`${titleId}-notes`} className="crm-form-label">Reason</label>
                  <textarea
                    id={`${titleId}-notes`}
                    className="crm-textarea"
                    style={{ width: '100%', minWidth: 0, minHeight: '4.25rem' }}
                    maxLength={1000}
                    disabled={submitting}
                    placeholder="Optional"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </div>
                <p className="crm-help">The deal must meet the destination stage’s requirements.</p>
                {selectedStage && (
                  <div className="crm-runs">
                    <div className="crm-panel-buttons">
                        {stageRequiresApproval && (
                          <span className="crm-pill crm-pill-warn" style={{ fontSize: '0.6875rem' }}>
                            <Lock size={10} />
                            {selectedStage.stage_gate.requires_approval ? 'Needs approval' : 'Approval to mark won'}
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

                    {(stageHasRequiredFields || stageHasRequiredRoles) && (
                      <div className="crm-dim" style={{ display: 'grid', gap: '0.25rem', overflowWrap: 'anywhere' }}>
                        {stageHasRequiredFields && (
                          <span>
                            Required fields:{' '}
                            <span className="crm-mono" style={{ color: 'var(--ds-foreground)' }}>
                              {selectedStage.stage_gate.required_fields.map(field => formatHumanLabel(field)).join(', ')}
                            </span>
                          </span>
                        )}
                        {stageHasRequiredRoles && (
                          <span>
                            Required committee roles:{' '}
                            <span className="crm-mono" style={{ color: 'var(--ds-foreground)' }}>
                              {selectedStage.stage_gate.required_link_roles.map(role => formatHumanLabel(role)).join(', ')}
                            </span>
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}



                {isSameDestination && (
                  <p className="crm-dim" style={{ margin: 0 }}>
                    Select a different pipeline or stage to transfer this deal.
                  </p>
                )}
              </>
            )}
    </RecordPanel>
  );
}
