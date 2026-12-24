'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, BarChart3, Check, ExternalLink, FlaskConical, GripVertical, Kanban, List, Lock, Plus, Radio, Settings2, ShieldCheck, Sparkles, TrendingUp, Users } from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';
import { useCrmStream } from '@/lib/use-crm-stream';
import { CreateRecordDialog } from './CreateRecordDialog';
import { StaleDealRescueButton } from './DealDeskAutopilotControls';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';

const PipelineBuilderDrawer = dynamic(
  () => import('./PipelineBuilderDrawer').then((m) => m.PipelineBuilderDrawer),
  { ssr: false },
);

interface StageColumn {
  stage: Record<string, unknown>;
  dealCount: number;
  rawCents: number;
  weightedCents: number;
  deals: Array<Record<string, unknown>>;
}

interface BoardData {
  source: 'live' | 'preview';
  pipeline: Record<string, unknown>;
  availablePipelines: Array<{ slug: string; name: string; is_default: boolean }>;
  totals: { dealCount: number; rawCents: number; weightedCents: number; currency: string };
  columns: StageColumn[];
}

interface SimulationSummary {
  would_pass: boolean;
  requires_approval: boolean;
  impact: {
    weighted_before_cents?: number;
    weighted_after_cents?: number;
    weighted_delta_cents?: number;
    currency?: string;
  };
  downstream_flows: string[];
  ledger_verdict: { verdict: string; reason?: string; source: string };
  simulation_digest: string;
}

interface GateFeedback {
  kind: 'gate_failed' | 'approval_required';
  dealId: string;
  dealTitle: string;
  deal: Record<string, unknown>;
  targetStageSlug: string;
  targetStage: string;
  message: string;
  violations?: Array<{ code: string; field: string | null; message: string }>;
  simulation?: SimulationSummary;
  approvalRequest?: {
    status: 'pending_approval' | 'approved' | 'error';
    actionId?: string;
    approvalUrl?: string;
    message?: string;
  };
}

function fieldInputMeta(field: string): { label: string; type: 'date' | 'currency' | 'percent' | 'text'; placeholder: string } {
  if (field === 'close_date') {
    return { label: 'Expected close date', type: 'date', placeholder: 'YYYY-MM-DD' };
  }
  if (field === 'amount_cents') {
    return { label: 'Deal amount (USD)', type: 'currency', placeholder: '25000' };
  }
  if (field === 'probability_bps') {
    return { label: 'Win probability (%)', type: 'percent', placeholder: '60' };
  }
  return { label: formatHumanLabel(field), type: 'text', placeholder: `Enter ${formatHumanLabel(field).toLowerCase()}` };
}

interface ForecastPayload {
  fiscal_quarter: string;
  date_range: { start: string; end: string };
  currency: string;
  totals: {
    closed_won_cents: number;
    commit_cents: number;
    best_case_cents: number;
    pipeline_cents: number;
    weighted_pipeline_cents: number;
    quota_cents: number;
    manager_commit_cents: number;
    attainment_bps: number | null;
    commit_attainment_bps: number | null;
  };
  reps: Array<{
    owner_id: string;
    quota_cents: number;
    closed_won_cents: number;
    commit_cents: number;
    best_case_cents: number;
    pipeline_cents: number;
    effective_commit_cents: number;
    attainment_bps: number | null;
    commit_attainment_bps: number | null;
    deal_count: number;
  }>;
}

interface AttributionChannel {
  channel: string;
  touch_count: number;
  deal_count: number;
  closed_won_credit_cents: number;
  open_pipeline_credit_cents: number;
}

export function PipelineBoard({ initialBoard }: { initialBoard: BoardData }) {
  const router = useRouter();
  const [viewMode, setViewMode] = useState<'board' | 'list' | 'forecast'>('board');
  const [forecastQuarter, setForecastQuarter] = useState<string>(() => {
    const now = new Date();
    const q = Math.floor(now.getUTCMonth() / 3) + 1;
    return `${now.getUTCFullYear()}-Q${q}`;
  });
  const [forecast, setForecast] = useState<ForecastPayload | null>(null);
  const [attribution, setAttribution] = useState<AttributionChannel[]>([]);
  const [loadingForecast, setLoadingForecast] = useState(false);
  const [columns, setColumns] = useState<StageColumn[]>(initialBoard.columns);
  const [feedback, setFeedback] = useState<GateFeedback | null>(null);
  const [remediateValues, setRemediateValues] = useState<Record<string, string>>({});
  const [remediating, setRemediating] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [requestingApproval, setRequestingApproval] = useState(false);
  const [busyDealId, setBusyDealId] = useState<string | null>(null);
  const [draggingDealId, setDraggingDealId] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<string | null>(null);
  const [createDealOpen, setCreateDealOpen] = useState(false);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderView, setBuilderView] = useState<'customize' | 'create'>('customize');
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setColumns(initialBoard.columns);
  }, [initialBoard.columns]);

  useEffect(() => {
    if (viewMode !== 'forecast') return;
    let cancelled = false;
    setLoadingForecast(true);
    Promise.all([
      fetch(`/api/crm/forecast?quarter=${encodeURIComponent(forecastQuarter)}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch('/api/crm/analytics/attribution').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([fJson, aJson]) => {
      if (cancelled) return;
      if (fJson?.ok && fJson.forecast) {
        setForecast(fJson.forecast as ForecastPayload);
      }
      if (aJson?.ok && Array.isArray(aJson.attribution?.by_channel)) {
        setAttribution(aJson.attribution.by_channel as AttributionChannel[]);
      }
      setLoadingForecast(false);
    });
    return () => {
      cancelled = true;
    };
  }, [viewMode, forecastQuarter]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, []);

  const stream = useCrmStream({
    enabled: initialBoard.source === 'live',
    onEvent: () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => router.refresh(), 300);
    },
  });

  const stageList = useMemo(
    () =>
      columns.map((c) => ({
        slug: String(c.stage.slug),
        name: String(c.stage.name),
        probabilityBps: Number(c.stage.probability_bps ?? 0),
      })),
    [columns],
  );

  const stageNameOf = (slug: string) =>
    stageList.find((s) => s.slug === slug)?.name ?? formatHumanLabel(slug);

  const applyOptimisticStageMove = (
    deal: Record<string, unknown>,
    targetStageSlug: string,
    extraPatch: Record<string, unknown> = {},
  ) => {
    const dealId = String(deal.id);
    const targetMeta = stageList.find((s) => s.slug === targetStageSlug);
    const mergedAmount =
      extraPatch.amount_cents !== undefined ? Number(extraPatch.amount_cents) : Number(deal.amount_cents ?? 0);
    const mergedProb =
      extraPatch.probability_bps !== undefined
        ? Number(extraPatch.probability_bps)
        : targetMeta?.probabilityBps ?? Number(deal.probability_bps ?? 0);
    const updatedDeal: Record<string, unknown> = {
      ...deal,
      ...extraPatch,
      stage_slug: targetStageSlug,
      days_in_stage: 0,
      is_rotting: false,
      weighted_cents: Math.round((mergedAmount * mergedProb) / 10000),
    };

    setColumns((prev) =>
      prev.map((col) => {
        const stSlug = String(col.stage.slug);
        const filtered = col.deals.filter((d) => String(d.id) !== dealId);
        const nextDeals = stSlug === targetStageSlug ? [updatedDeal, ...filtered] : filtered;
        return {
          ...col,
          dealCount: nextDeals.length,
          rawCents: nextDeals.reduce((sum, d) => sum + Number(d.amount_cents ?? 0), 0),
          weightedCents: nextDeals.reduce((sum, d) => sum + Number(d.weighted_cents ?? 0), 0),
          deals: nextDeals,
        };
      }),
    );
  };

  const seedRemediationDefaults = (
    deal: Record<string, unknown>,
    violations?: Array<{ code: string; field: string | null; message: string }>,
  ) => {
    const defaults: Record<string, string> = {};
    for (const v of violations ?? []) {
      if (!v.field) continue;
      if (v.field === 'close_date') {
        const existing = deal.close_date ? String(deal.close_date).slice(0, 10) : '';
        defaults[v.field] = existing || new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
      } else if (v.field === 'amount_cents') {
        const cents = Number(deal.amount_cents ?? 0);
        defaults[v.field] = cents > 0 ? String(Math.round(cents / 100)) : '';
      } else if (v.field === 'probability_bps') {
        const bps = Number(deal.probability_bps ?? 0);
        defaults[v.field] = bps > 0 ? String(Math.round(bps / 100)) : '';
      } else {
        defaults[v.field] = deal[v.field] ? String(deal[v.field]) : '';
      }
    }
    setRemediateValues(defaults);
  };

  const moveDealStage = async (
    deal: Record<string, unknown>,
    targetStageSlug: string,
    extraPatch: Record<string, unknown> = {},
  ) => {
    const dealId = String(deal.id);
    if (String(deal.stage_slug) === targetStageSlug && Object.keys(extraPatch).length === 0) return;
    setBusyDealId(dealId);
    if (Object.keys(extraPatch).length === 0) {
      setFeedback(null);
    }

    try {
      const res = await fetch(`/api/crm/objects/deal/records/${encodeURIComponent(dealId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...extraPatch, stage_slug: targetStageSlug }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        record?: Record<string, unknown>;
        error?: {
          code?: string;
          message?: string;
          details?: { violations?: Array<{ code: string; field: string | null; message: string }> };
        };
      };

      if (!res.ok || !json.ok) {
        const violations = json.error?.details?.violations;
        const mergedDeal = { ...deal, ...extraPatch };
        setFeedback({
          kind: res.status === 403 ? 'approval_required' : 'gate_failed',
          dealId,
          dealTitle: String(deal.title),
          deal: mergedDeal,
          targetStageSlug,
          targetStage: stageNameOf(targetStageSlug),
          message: json.error?.message ?? `Stage transition blocked (${res.status})`,
          violations,
        });
        seedRemediationDefaults(mergedDeal, violations);
        return;
      }

      setFeedback(null);
      setRemediateValues({});
      applyOptimisticStageMove(deal, targetStageSlug, { ...extraPatch, ...(json.record ?? {}) });
    } finally {
      setBusyDealId(null);
    }
  };

  const handleInlineRemediate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!feedback) return;
    const missingFields = Array.from(
      new Set((feedback.violations ?? []).map((v) => v.field).filter((f): f is string => Boolean(f))),
    );
    const patch: Record<string, unknown> = {};
    for (const field of missingFields) {
      const raw = (remediateValues[field] ?? '').trim();
      if (!raw) continue;
      if (field === 'amount_cents') {
        const dollars = Number(raw);
        if (!Number.isNaN(dollars)) patch.amount_cents = Math.round(dollars * 100);
      } else if (field === 'probability_bps') {
        const pct = Number(raw);
        if (!Number.isNaN(pct)) patch.probability_bps = Math.round(pct * 100);
      } else {
        patch[field] = raw;
      }
    }
    setRemediating(true);
    try {
      await moveDealStage(feedback.deal, feedback.targetStageSlug, patch);
    } finally {
      setRemediating(false);
    }
  };

  const handleSimulateMove = async () => {
    if (!feedback || simulating) return;
    setSimulating(true);
    try {
      const patch: Record<string, unknown> = {};
      for (const [field, raw] of Object.entries(remediateValues)) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (field === 'amount_cents') {
          const d = Number(trimmed);
          if (!Number.isNaN(d)) patch.amount_cents = Math.round(d * 100);
        } else if (field === 'probability_bps') {
          const p = Number(trimmed);
          if (!Number.isNaN(p)) patch.probability_bps = Math.round(p * 100);
        } else {
          patch[field] = trimmed;
        }
      }
      const res = await fetch('/api/crm/agents/simulate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'stage_move',
          deal_id: feedback.dealId,
          target_stage: feedback.targetStageSlug,
          patch,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; simulation?: SimulationSummary };
      if (res.ok && json.ok && json.simulation) {
        setFeedback((prev) => (prev ? { ...prev, simulation: json.simulation } : null));
      }
    } finally {
      setSimulating(false);
    }
  };

  const handleRequestStageApproval = async () => {
    if (!feedback || requestingApproval) return;
    setRequestingApproval(true);
    try {
      const res = await fetch(
        `/api/crm/deals/${encodeURIComponent(feedback.dealId)}/request-stage-approval`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target_stage: feedback.targetStageSlug }),
        },
      );
      const json = (await res.json()) as {
        ok?: boolean;
        status?: string;
        actionId?: string;
        approvalUrl?: string;
        record?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setFeedback((prev) =>
          prev
            ? {
                ...prev,
                approvalRequest: {
                  status: 'error',
                  message: json.error?.message ?? `Approval request failed (${res.status})`,
                },
              }
            : null,
        );
        return;
      }
      if (json.status === 'approved') {
        applyOptimisticStageMove(feedback.deal, feedback.targetStageSlug, json.record ?? {});
        setFeedback(null);
        return;
      }
      setFeedback((prev) =>
        prev
          ? {
              ...prev,
              approvalRequest: {
                status: 'pending_approval',
                actionId: json.actionId,
                approvalUrl: json.approvalUrl,
              },
            }
          : null,
      );
    } catch {
      setFeedback((prev) =>
        prev
          ? {
              ...prev,
              approvalRequest: {
                status: 'error',
                message: 'Could not reach Archway CRM API to request approval.',
              },
            }
          : null,
      );
    } finally {
      setRequestingApproval(false);
    }
  };

  const allDeals = columns.flatMap((c) => c.deals);
  const liveRawCents = columns.reduce((sum, col) => sum + col.rawCents, 0);
  const liveWeightedCents = columns.reduce((sum, col) => sum + col.weightedCents, 0);

  return (
    <div className="crm-page">
      {/* Calm control bar */}
      <div className="crm-section-head">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.625rem' }}>
          <select
            aria-label="Select pipeline"
            className="crm-select"
            style={{ fontWeight: 600 }}
            value={String(initialBoard.pipeline.slug)}
            onChange={(e) => router.push(`/pipeline?pipeline=${encodeURIComponent(e.target.value)}`)}
          >
            {initialBoard.availablePipelines.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() => {
              setBuilderView('customize');
              setBuilderOpen(true);
            }}
          >
            <Settings2 size={13} /> Customize Pipeline
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() => {
              setBuilderView('create');
              setBuilderOpen(true);
            }}
          >
            <Plus size={13} /> New Pipeline
          </button>

          <span className="crm-pill crm-num" style={{ backgroundColor: 'var(--ds-card)' }}>
            <span style={{ color: 'var(--ds-dim)', fontFamily: 'var(--ds-font-sans)' }}>Raw</span>
            <strong>{formatCurrencyCents(liveRawCents, initialBoard.totals.currency)}</strong>
          </span>
          <span className="crm-pill crm-num" style={{ backgroundColor: 'var(--ds-card)' }}>
            <span style={{ color: 'var(--ds-dim)', fontFamily: 'var(--ds-font-sans)' }}>Weighted</span>
            <strong>{formatCurrencyCents(liveWeightedCents, initialBoard.totals.currency)}</strong>
          </span>
          <span className="crm-mono crm-muted" style={{ fontSize: '0.75rem' }}>
            {allDeals.length} {allDeals.length === 1 ? 'deal' : 'deals'}
          </span>
          {initialBoard.source === 'live' && (
            <span className="crm-pill" title="Org-scoped Server-Sent Events live stream">
              <span
                className={`crm-live-dot ${stream.connected ? '' : 'crm-live-dot-warn'}`}
                aria-hidden="true"
              />
              {stream.connected ? 'Live' : 'Connecting'}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <div className="crm-tabs" role="tablist" aria-label="Pipeline view mode">
            <button
              type="button"
              className="crm-tab"
              data-active={viewMode === 'board'}
              onClick={() => setViewMode('board')}
            >
              <Kanban size={13} style={{ display: 'inline', marginRight: 4, verticalAlign: '-2px' }} />
              Board
            </button>
            <button
              type="button"
              className="crm-tab"
              data-active={viewMode === 'list'}
              onClick={() => setViewMode('list')}
            >
              <List size={13} style={{ display: 'inline', marginRight: 4, verticalAlign: '-2px' }} />
              Compact List
            </button>
            <button
              type="button"
              className="crm-tab"
              data-active={viewMode === 'forecast'}
              onClick={() => setViewMode('forecast')}
            >
              <BarChart3 size={13} style={{ display: 'inline', marginRight: 4, verticalAlign: '-2px' }} />
              Forecast
            </button>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() =>
              dispatchRevenueAgentAsk({
                question: 'Which deals are most likely to slip this month?',
                routeContext: '/pipeline',
              })
            }
          >
            <Sparkles size={13} /> Ask Agent
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-primary crm-btn-sm"
            onClick={() => setCreateDealOpen(true)}
          >
            <Plus size={13} /> New Deal
          </button>
          <Link href="/directory/deal" className="crm-btn crm-btn-sm">
            View all in Directory
          </Link>
        </div>
      </div>

      {stream.lastToast && (
        <div className="crm-redirect-banner" role="status">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <Radio size={14} style={{ color: 'var(--ds-info)' }} />
            <span>{stream.lastToast}</span>
          </span>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={stream.clearToast}>
            Dismiss
          </button>
        </div>
      )}

      {/* Structured Stage-Gate Blueprint remediation drawer (422) or Action Ledger approval prompt (403) */}
      {feedback && (() => {
        const missingFields = Array.from(
          new Set((feedback.violations ?? []).map((v) => v.field).filter((f): f is string => Boolean(f))),
        );
        return (
          <div className={feedback.kind === 'approval_required' ? 'crm-approval-callout' : 'crm-gate-callout'} role="alert">
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem' }}>
              <strong
                style={{
                  display: 'inline-flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: '0.5rem',
                  color: feedback.kind === 'approval_required' ? 'var(--ds-warning)' : 'var(--ds-danger)',
                }}
              >
                {feedback.kind === 'approval_required' ? <Lock size={15} /> : <AlertTriangle size={15} />}
                <span>
                  {feedback.kind === 'approval_required'
                    ? `Action Ledger approval required · ${feedback.dealTitle} → ${feedback.targetStage}`
                    : `Stage-Gate Blueprint blocked · ${feedback.dealTitle} → ${feedback.targetStage}`}
                </span>
                <span
                  className={`crm-pill crm-mono ${feedback.kind === 'approval_required' ? 'crm-pill-warn' : 'crm-pill-danger'}`}
                  style={{ borderRadius: '4px', backgroundColor: 'var(--ds-card)' }}
                >
                  {feedback.kind === 'approval_required' ? '403' : '422'}
                </span>
              </strong>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                {feedback.kind === 'approval_required' ? (
                  feedback.approvalRequest?.approvalUrl ? (
                    <a
                      href={feedback.approvalRequest.approvalUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="crm-btn crm-btn-primary crm-btn-sm"
                    >
                      Approve in Action Ledger
                      <ExternalLink size={12} />
                    </a>
                  ) : (
                    <button
                      type="button"
                      className="crm-btn crm-btn-primary crm-btn-sm"
                      disabled={requestingApproval}
                      onClick={handleRequestStageApproval}
                    >
                      {requestingApproval ? 'Requesting warrant...' : 'Request Action Ledger approval'}
                    </button>
                  )
                ) : (
                  <Link
                    href={`/records/deal/${encodeURIComponent(feedback.dealId)}`}
                    className="crm-btn crm-btn-sm"
                  >
                    Open Deal 360 →
                  </Link>
                )}
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={simulating}
                  onClick={handleSimulateMove}
                  title="Zero-write dry-run simulation of stage gate, forecast delta, and Action Ledger policy"
                >
                  <FlaskConical size={12} />
                  {simulating ? 'Simulating...' : 'Simulate impact'}
                </button>
                <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setFeedback(null)}>
                  Dismiss
                </button>
              </div>
            </div>

            <div style={{ fontSize: '0.8125rem' }}>{feedback.message}</div>

            {feedback.simulation && (
              <div
                style={{
                  padding: '0.5rem 0.75rem',
                  borderRadius: 'var(--ds-radius-sm)',
                  border: '1px solid var(--ds-line)',
                  backgroundColor: 'var(--ds-card)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: '0.625rem',
                  fontSize: '0.75rem',
                }}
              >
                <span className="crm-pill crm-pill-agent crm-mono">Zero-Write Dry-Run</span>
                <span className="crm-num">
                  Weighted Δ:{' '}
                  <strong>
                    {(feedback.simulation.impact.weighted_delta_cents ?? 0) >= 0 ? '+' : ''}
                    {formatCurrencyCents(
                      feedback.simulation.impact.weighted_delta_cents ?? 0,
                      feedback.simulation.impact.currency ?? 'USD',
                    )}
                  </strong>
                </span>
                <span className="crm-pill crm-mono">
                  Ledger: {feedback.simulation.ledger_verdict.verdict} ({feedback.simulation.ledger_verdict.source})
                </span>
                <span className="crm-dim crm-mono">
                  Flows: {feedback.simulation.downstream_flows.join(', ')}
                </span>
                <span className="crm-dim crm-mono" style={{ marginLeft: 'auto' }}>
                  {feedback.simulation.simulation_digest.slice(0, 20)}…
                </span>
              </div>
            )}

            {feedback.approvalRequest?.status === 'pending_approval' && (
              <div style={{ fontSize: '0.8125rem', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <span className="crm-pill crm-pill-warn crm-mono">
                  Action {feedback.approvalRequest.actionId ?? 'pending'}
                </span>
                <span>Warrant queued in Action Ledger. Once approved, this deal moves automatically.</span>
              </div>
            )}
            {feedback.approvalRequest?.status === 'error' && (
              <div style={{ fontSize: '0.8125rem', color: 'var(--ds-danger)', fontWeight: 500 }}>
                {feedback.approvalRequest.message}
              </div>
            )}

            {feedback.violations && feedback.violations.length > 0 && (
              <ul style={{ margin: '0.125rem 0 0 1.25rem', padding: 0, fontSize: '0.8125rem', display: 'grid', gap: '0.25rem' }}>
                {feedback.violations.map((v, i) => (
                  <li key={i}>
                    {v.field ? <span className="crm-mono" style={{ fontWeight: 600 }}>{v.field}: </span> : null}
                    {v.message}
                  </li>
                ))}
              </ul>
            )}

            {/* 3-Second Inline Stage-Gate Remediation Drawer */}
            {feedback.kind === 'gate_failed' && missingFields.length > 0 && (
              <form
                onSubmit={handleInlineRemediate}
                style={{
                  marginTop: '0.375rem',
                  paddingTop: '0.625rem',
                  borderTop: '1px solid color-mix(in srgb, var(--ds-danger) 20%, transparent)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'flex-end',
                  gap: '0.625rem',
                }}
              >
                {missingFields.map((field) => {
                  const meta = fieldInputMeta(field);
                  return (
                    <label
                      key={field}
                      style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', fontWeight: 500, minWidth: '11rem' }}
                    >
                      <span>{meta.label}</span>
                      <input
                        className="crm-input"
                        style={{ minHeight: '2rem', fontSize: '0.8125rem', backgroundColor: 'var(--ds-card)' }}
                        type={meta.type === 'date' ? 'date' : meta.type === 'currency' || meta.type === 'percent' ? 'number' : 'text'}
                        min={meta.type === 'currency' || meta.type === 'percent' ? 0 : undefined}
                        max={meta.type === 'percent' ? 100 : undefined}
                        step={meta.type === 'currency' ? '100' : '1'}
                        required
                        placeholder={meta.placeholder}
                        value={remediateValues[field] ?? ''}
                        onChange={(e) =>
                          setRemediateValues((prev) => ({
                            ...prev,
                            [field]: e.target.value,
                          }))
                        }
                      />
                    </label>
                  );
                })}
                <button
                  type="submit"
                  className="crm-btn crm-btn-primary crm-btn-sm"
                  style={{ minHeight: '2rem' }}
                  disabled={remediating}
                >
                  <Check size={13} />
                  {remediating ? 'Saving & advancing...' : `Save & move to ${feedback.targetStage}`}
                </button>
              </form>
            )}
          </div>
        );
      })()}

      {allDeals.length === 0 ? (
        <div className="crm-empty-card">
          <div className="crm-empty-icon" aria-hidden="true">
            <TrendingUp size={20} />
          </div>
          <h2 style={{ margin: 0, fontSize: '1.125rem', fontWeight: 600 }}>
            Start your {String(initialBoard.pipeline.name)} pipeline
          </h2>
          <p className="crm-muted" style={{ margin: 0, maxWidth: '28rem' }}>
            {columns.length} GitOps stages with integer-cents probability forecasting and Stage-Gate Blueprints are
            configured and ready.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.375rem' }}>
            <Link href="/directory/deal" className="crm-btn crm-btn-primary">
              Browse Deals
            </Link>
            <Link href="/directory/company" className="crm-btn">
              Import CSV with dedupe
            </Link>
          </div>
        </div>
      ) : viewMode === 'board' ? (
        <div className="crm-board">
          {columns.map((col) => {
            const st = col.stage;
            const gate = (st.stage_gate_json ?? {}) as {
              required_fields?: string[];
              required_link_roles?: string[];
              requires_approval?: boolean;
            };
            const hasGate =
              Boolean(gate.requires_approval) ||
              (gate.required_fields?.length ?? 0) > 0 ||
              (gate.required_link_roles?.length ?? 0) > 0;
            const rottingDays = st.rotting_days ? Number(st.rotting_days) : null;

            const stageSlug = String(st.slug);
            const isDropTarget = dragOverStage === stageSlug && draggingDealId !== null;
            return (
              <div
                key={stageSlug}
                className="crm-stage-col"
                data-drop-target={isDropTarget ? 'true' : undefined}
                onDragOver={(e) => {
                  if (!draggingDealId) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverStage !== stageSlug) setDragOverStage(stageSlug);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dragOverStage === stageSlug) {
                    setDragOverStage(null);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const droppedId = e.dataTransfer.getData('text/plain') || draggingDealId;
                  setDragOverStage(null);
                  setDraggingDealId(null);
                  if (!droppedId) return;
                  const dealObj = allDeals.find((d) => String(d.id) === droppedId);
                  if (dealObj && String(dealObj.stage_slug) !== stageSlug) {
                    void moveDealStage(dealObj, stageSlug);
                  }
                }}
              >
                <div className="crm-stage-head">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.375rem' }}>
                    <span style={{ fontWeight: 600, fontSize: '0.8125rem' }}>{String(st.name)}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                      {hasGate && (
                        <span
                          className={`crm-pill ${gate.requires_approval ? 'crm-pill-warn' : ''}`}
                          style={{ fontSize: '0.6875rem', padding: '0.0625rem 0.4375rem' }}
                          title={
                            gate.requires_approval
                              ? 'Stage requires Action Ledger approval warrant'
                              : 'Stage-Gate Blueprint active'
                          }
                        >
                          {gate.requires_approval ? <Lock size={10} /> : <ShieldCheck size={10} />}
                          {gate.requires_approval ? 'Warrant' : 'Gate'}
                        </span>
                      )}
                      <span
                        className="crm-pill crm-mono"
                        style={{ backgroundColor: 'var(--ds-card)', fontSize: '0.6875rem', padding: '0.0625rem 0.4375rem' }}
                      >
                        {col.dealCount}
                      </span>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.375rem' }}>
                    <span className="crm-num" style={{ fontSize: '0.75rem', fontWeight: 600 }}>
                      {formatCurrencyCents(col.rawCents, initialBoard.totals.currency)}
                    </span>
                    <span className="crm-dim crm-num" style={{ fontSize: '0.6875rem' }}>
                      Wt {formatCurrencyCents(col.weightedCents, initialBoard.totals.currency)} ·{' '}
                      {Math.round(Number(st.probability_bps ?? 0) / 100)}%
                    </span>
                  </div>
                  <div className="crm-dim" style={{ fontSize: '0.6875rem' }}>
                    {rottingDays ? `Rotting threshold · ${rottingDays}d SLA` : 'Rotting threshold · No SLA'}
                  </div>
                </div>

                {col.deals.length === 0 ? (
                  <div className="crm-stage-empty">
                    <span className="crm-muted" style={{ fontSize: '0.75rem', fontWeight: 500 }}>
                      No deals in {String(st.name)}
                    </span>
                    {gate.requires_approval && (
                      <span className="crm-dim" style={{ fontSize: '0.6875rem' }}>
                        Requires verified warrant
                      </span>
                    )}
                  </div>
                ) : (
                  col.deals.map((deal) => {
                    const dealId = String(deal.id);
                    const highlight =
                      feedback?.dealId === dealId
                        ? feedback.kind === 'approval_required'
                          ? 'warn'
                          : 'danger'
                        : undefined;
                    return (
                      <article
                        key={dealId}
                        className="crm-deal-card"
                        data-highlight={highlight}
                        data-dragging={draggingDealId === dealId ? 'true' : undefined}
                        draggable={busyDealId !== dealId}
                        onDragStart={(e) => {
                          setDraggingDealId(dealId);
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', dealId);
                        }}
                        onDragEnd={() => {
                          setDraggingDealId(null);
                          setDragOverStage(null);
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.25rem' }}>
                          <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                            <span className="crm-dim" style={{ fontSize: '0.6875rem', fontWeight: 500 }}>
                              {String(deal.company_name ?? 'Unlinked company')}
                            </span>
                            <Link
                              href={`/records/deal/${dealId}`}
                              style={{ fontWeight: 600, fontSize: '0.8125rem', lineHeight: 1.35, textDecoration: 'none' }}
                            >
                              {String(deal.title)}
                            </Link>
                          </div>
                          <span
                            className="crm-dim"
                            aria-hidden="true"
                            title="Drag card onto another stage column"
                            style={{ flexShrink: 0, paddingTop: '0.125rem', opacity: 0.65 }}
                          >
                            <GripVertical size={13} />
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '0.5rem' }}>
                          <span className="crm-num" style={{ fontWeight: 600, fontSize: '0.9375rem' }}>
                            {formatCurrencyCents(Number(deal.amount_cents ?? 0), String(deal.currency ?? 'USD'))}
                          </span>
                          <span className="crm-dim crm-num" style={{ fontSize: '0.6875rem' }}>
                            {Math.round(Number(deal.probability_bps ?? 0) / 100)}% ·{' '}
                            {formatShortDate(deal.close_date ? String(deal.close_date) : null)}
                          </span>
                        </div>

                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                          {Boolean(deal.is_rotting) ? (
                            <span className="crm-pill crm-pill-danger crm-mono" style={{ fontSize: '0.6875rem' }}>
                              Rotting · {String(deal.days_in_stage)}d
                            </span>
                          ) : (
                            <span className="crm-dim crm-mono" style={{ fontSize: '0.6875rem' }}>
                              {String(deal.days_in_stage ?? 0)}d in stage
                            </span>
                          )}
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', marginLeft: 'auto' }}>
                            {Number(deal.linked_count ?? 0) > 0 && (
                              <span className="crm-pill crm-mono" style={{ fontSize: '0.6875rem', padding: '0 0.375rem' }}>
                                <Users size={10} /> {String(deal.linked_count)}
                              </span>
                            )}
                            <span className="crm-dim" style={{ fontSize: '0.6875rem' }}>
                              {String(deal.owner_id ?? 'unassigned')}
                            </span>
                          </div>
                        </div>
                        {Boolean(deal.is_rotting) && (
                          <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                            <StaleDealRescueButton
                              dealId={dealId}
                              dealTitle={String(deal.title)}
                              compact
                            />
                          </div>
                        )}

                        <select
                          aria-label={`Move ${String(deal.title)} stage`}
                          className="crm-select"
                          disabled={busyDealId === dealId}
                          value={String(deal.stage_slug)}
                          onChange={(e) => moveDealStage(deal, e.target.value)}
                        >
                          {stageList.map((s) => (
                            <option key={s.slug} value={s.slug}>
                              Move stage: {s.name}
                            </option>
                          ))}
                        </select>
                      </article>
                    );
                  })
                )}
              </div>
            );
          })}
        </div>
      ) : viewMode === 'forecast' ? (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <span className="crm-muted" style={{ fontSize: '0.8125rem' }}>
              Quarterly Commit, Best Case, Rep Quota Attainment &amp; Multi-Touch Attribution
            </span>
            <select
              aria-label="Select fiscal quarter"
              className="crm-select"
              value={forecastQuarter}
              onChange={(e) => setForecastQuarter(e.target.value)}
            >
              <option value="2026-Q4">2026-Q4</option>
              <option value="2027-Q1">2027-Q1</option>
              <option value="2027-Q2">2027-Q2</option>
              <option value="2027-Q3">2027-Q3</option>
              <option value="2027-Q4">2027-Q4</option>
            </select>
          </div>
          {loadingForecast && !forecast ? (
            <div className="crm-card" style={{ padding: '1.5rem', textAlign: 'center' }}>
              <span className="crm-muted">Loading quarterly forecast, quotas, and attribution...</span>
            </div>
          ) : (
            <>
              <div className="crm-kpi-grid">
                <div className="crm-card" style={{ padding: '0.875rem 1rem' }}>
                  <div className="crm-eyebrow">Closed Won ({forecast?.fiscal_quarter ?? 'Current Quarter'})</div>
                  <div className="crm-num" style={{ fontSize: '1.375rem', fontWeight: 700, marginTop: '0.25rem' }}>
                    {formatCurrencyCents(forecast?.totals.closed_won_cents ?? 0, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                  <div className="crm-dim" style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>
                    {forecast?.totals.attainment_bps !== null && forecast?.totals.attainment_bps !== undefined
                      ? `${(forecast.totals.attainment_bps / 100).toFixed(1)}% of team quota`
                      : 'Set rep quotas via /v1/forecast/quotas'}
                  </div>
                </div>
                <div className="crm-card" style={{ padding: '0.875rem 1rem' }}>
                  <div className="crm-eyebrow">Commit Forecast</div>
                  <div className="crm-num" style={{ fontSize: '1.375rem', fontWeight: 700, marginTop: '0.25rem' }}>
                    {formatCurrencyCents(forecast?.totals.commit_cents ?? 0, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                  <div className="crm-dim" style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>
                    Manager call: {formatCurrencyCents(forecast?.totals.manager_commit_cents ?? 0, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                </div>
                <div className="crm-card" style={{ padding: '0.875rem 1rem' }}>
                  <div className="crm-eyebrow">Best Case</div>
                  <div className="crm-num" style={{ fontSize: '1.375rem', fontWeight: 700, marginTop: '0.25rem' }}>
                    {formatCurrencyCents(forecast?.totals.best_case_cents ?? 0, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                  <div className="crm-dim" style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>
                    Mid-to-late probability deals
                  </div>
                </div>
                <div className="crm-card" style={{ padding: '0.875rem 1rem' }}>
                  <div className="crm-eyebrow">Open Pipeline (Weighted)</div>
                  <div className="crm-num" style={{ fontSize: '1.375rem', fontWeight: 700, marginTop: '0.25rem' }}>
                    {formatCurrencyCents(forecast?.totals.weighted_pipeline_cents ?? liveWeightedCents, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                  <div className="crm-dim" style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>
                    Raw: {formatCurrencyCents(forecast?.totals.pipeline_cents ?? liveRawCents, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                </div>
              </div>

              <div className="crm-table-wrap">
                <table className="crm-table">
                  <thead>
                    <tr>
                      <th>Owner</th>
                      <th style={{ textAlign: 'right' }}>Deals</th>
                      <th style={{ textAlign: 'right' }}>Quota</th>
                      <th style={{ textAlign: 'right' }}>Closed Won</th>
                      <th style={{ textAlign: 'right' }}>Commit</th>
                      <th style={{ textAlign: 'right' }}>Best Case</th>
                      <th style={{ textAlign: 'right' }}>Commit Attainment</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(forecast?.reps ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={7} className="crm-muted" style={{ textAlign: 'center', padding: '1rem' }}>
                          No forecast rows in this quarter yet.
                        </td>
                      </tr>
                    ) : (
                      (forecast?.reps ?? []).map((rep) => (
                        <tr key={rep.owner_id}>
                          <td style={{ fontWeight: 600 }}>{rep.owner_id}</td>
                          <td className="crm-num" style={{ textAlign: 'right' }}>{rep.deal_count}</td>
                          <td className="crm-num crm-muted" style={{ textAlign: 'right' }}>
                            {formatCurrencyCents(rep.quota_cents, forecast?.currency ?? 'USD')}
                          </td>
                          <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                            {formatCurrencyCents(rep.closed_won_cents, forecast?.currency ?? 'USD')}
                          </td>
                          <td className="crm-num" style={{ textAlign: 'right' }}>
                            {formatCurrencyCents(rep.commit_cents, forecast?.currency ?? 'USD')}
                          </td>
                          <td className="crm-num crm-muted" style={{ textAlign: 'right' }}>
                            {formatCurrencyCents(rep.best_case_cents, forecast?.currency ?? 'USD')}
                          </td>
                          <td className="crm-num" style={{ textAlign: 'right' }}>
                            {rep.commit_attainment_bps !== null ? (
                              <span className={`crm-pill ${rep.commit_attainment_bps >= 10000 ? 'crm-pill-ok' : ''}`}>
                                {(rep.commit_attainment_bps / 100).toFixed(1)}%
                              </span>
                            ) : (
                              <span className="crm-dim">—</span>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {attribution.length > 0 && (
                <div className="crm-card" style={{ padding: '1rem' }}>
                  <div className="crm-eyebrow" style={{ marginBottom: '0.625rem' }}>
                    Multi-Touch Channel Revenue Attribution
                  </div>
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    {attribution.map((row) => (
                      <div
                        key={row.channel}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.75rem',
                          fontSize: '0.8125rem',
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>
                          {formatHumanLabel(row.channel)}{' '}
                          <span className="crm-dim crm-mono" style={{ fontWeight: 400 }}>
                            ({row.deal_count} deals · {row.touch_count} touches)
                          </span>
                        </span>
                        <span className="crm-num">
                          Won <strong>{formatCurrencyCents(row.closed_won_credit_cents, forecast?.currency ?? 'USD')}</strong> · Pipeline{' '}
                          {formatCurrencyCents(row.open_pipeline_credit_cents, forecast?.currency ?? 'USD')}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="crm-table-wrap">
          <table className="crm-table">
            <thead>
              <tr>
                <th>Deal</th>
                <th>Company</th>
                <th>Stage</th>
                <th style={{ textAlign: 'right' }}>Amount</th>
                <th style={{ textAlign: 'right' }}>Weighted</th>
                <th style={{ textAlign: 'right' }}>Close date</th>
                <th>Health</th>
              </tr>
            </thead>
            <tbody>
              {allDeals.map((deal) => (
                <tr key={String(deal.id)}>
                  <td>
                    <Link href={`/records/deal/${String(deal.id)}`} style={{ fontWeight: 600, textDecoration: 'none' }}>
                      {String(deal.title)}
                    </Link>
                  </td>
                  <td className="crm-muted">{String(deal.company_name ?? '—')}</td>
                  <td>
                    <span className="crm-pill">{stageNameOf(String(deal.stage_slug ?? ''))}</span>
                  </td>
                  <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                    {formatCurrencyCents(Number(deal.amount_cents ?? 0), String(deal.currency ?? 'USD'))}
                  </td>
                  <td className="crm-num crm-muted" style={{ textAlign: 'right' }}>
                    {formatCurrencyCents(Number(deal.weighted_cents ?? 0), String(deal.currency ?? 'USD'))}
                  </td>
                  <td className="crm-num crm-muted" style={{ textAlign: 'right' }}>
                    {formatShortDate(deal.close_date ? String(deal.close_date) : null)}
                  </td>
                  <td>
                    {Boolean(deal.is_rotting) ? (
                      <span className="crm-pill crm-pill-danger crm-mono">Rotting ({String(deal.days_in_stage)}d)</span>
                    ) : (
                      <span className="crm-pill crm-pill-ok">On track</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <CreateRecordDialog
        open={createDealOpen}
        initialObjectSlug="deal"
        allowSwitchObject={false}
        defaultPipelineSlug={String(initialBoard.pipeline.slug)}
        pipelineStages={stageList}
        onClose={() => setCreateDealOpen(false)}
        onCreated={(_slug, rec) => {
          const targetStage = String(rec.stage_slug ?? stageList[0]?.slug ?? 'qualification');
          const amt = Number(rec.amount_cents ?? 0);
          const prob = Number(rec.probability_bps ?? 2500);
          const weighted = Math.round((amt * prob) / 10000);
          setColumns((prev) =>
            prev.map((col) => {
              if (String(col.stage.slug) !== targetStage) return col;
              const nextDeals = [{ ...rec, weighted_cents: weighted }, ...col.deals];
              return {
                ...col,
                deals: nextDeals,
                dealCount: nextDeals.length,
                rawCents: col.rawCents + amt,
                weightedCents: col.weightedCents + weighted,
              };
            }),
          );
          router.refresh();
        }}
      />

      {builderOpen && (
        <PipelineBuilderDrawer
          mode="drawer"
          open={builderOpen}
          initialPipelineSlug={String(initialBoard.pipeline.slug)}
          initialView={builderView}
          onClose={() => setBuilderOpen(false)}
          onChanged={(nextSlug) => {
            if (nextSlug && nextSlug !== String(initialBoard.pipeline.slug)) {
              router.push(`/pipeline?pipeline=${encodeURIComponent(nextSlug)}`);
            } else {
              router.refresh();
            }
          }}
        />
      )}
    </div>
  );
}
