'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { AlertTriangle, Kanban, List, Lock, ShieldCheck, TrendingUp, Users } from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';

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

interface GateFeedback {
  kind: 'gate_failed' | 'approval_required';
  dealId: string;
  dealTitle: string;
  targetStage: string;
  message: string;
  violations?: Array<{ code: string; field: string | null; message: string }>;
}

export function PipelineBoard({ initialBoard }: { initialBoard: BoardData }) {
  const router = useRouter();
  const [viewMode, setViewMode] = useState<'board' | 'list'>('board');
  const [columns, setColumns] = useState<StageColumn[]>(initialBoard.columns);
  const [feedback, setFeedback] = useState<GateFeedback | null>(null);
  const [busyDealId, setBusyDealId] = useState<string | null>(null);

  const stageList = columns.map((c) => ({
    slug: String(c.stage.slug),
    name: String(c.stage.name),
    probabilityBps: Number(c.stage.probability_bps ?? 0),
  }));

  const stageNameOf = (slug: string) =>
    stageList.find((s) => s.slug === slug)?.name ?? formatHumanLabel(slug);

  const moveDealStage = async (deal: Record<string, unknown>, targetStageSlug: string) => {
    const dealId = String(deal.id);
    if (String(deal.stage_slug) === targetStageSlug) return;
    setBusyDealId(dealId);
    setFeedback(null);

    try {
      const res = await fetch(`/api/crm/objects/deal/records/${encodeURIComponent(dealId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stage_slug: targetStageSlug }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        error?: {
          code?: string;
          message?: string;
          details?: { violations?: Array<{ code: string; field: string | null; message: string }> };
        };
      };

      if (!res.ok || !json.ok) {
        setFeedback({
          kind: res.status === 403 ? 'approval_required' : 'gate_failed',
          dealId,
          dealTitle: String(deal.title),
          targetStage: stageNameOf(targetStageSlug),
          message: json.error?.message ?? `Stage transition blocked (${res.status})`,
          violations: json.error?.details?.violations,
        });
        return;
      }

      // Move card optimistically across columns and recompute integer-cents totals
      const targetMeta = stageList.find((s) => s.slug === targetStageSlug);
      const updatedDeal: Record<string, unknown> = {
        ...deal,
        stage_slug: targetStageSlug,
        days_in_stage: 0,
        is_rotting: false,
        weighted_cents: Math.round(
          (Number(deal.amount_cents ?? 0) * (targetMeta?.probabilityBps ?? Number(deal.probability_bps ?? 0))) / 10000,
        ),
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
    } finally {
      setBusyDealId(null);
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
          </div>
          <Link href="/directory/deal" className="crm-btn crm-btn-sm">
            View all in Directory
          </Link>
        </div>
      </div>

      {/* Structured Stage-Gate Blueprint violation (422) or Action Ledger approval prompt (403) */}
      {feedback && (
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
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <Link
                href={feedback.kind === 'approval_required' ? '/today' : `/records/deal/${encodeURIComponent(feedback.dealId)}`}
                className="crm-btn crm-btn-primary crm-btn-sm"
              >
                {feedback.kind === 'approval_required' ? 'Review in Today →' : 'Complete missing criteria →'}
              </Link>
              <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setFeedback(null)}>
                Dismiss
              </button>
            </div>
          </div>
          <div style={{ fontSize: '0.8125rem' }}>{feedback.message}</div>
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
        </div>
      )}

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

            return (
              <div key={String(st.slug)} className="crm-stage-col">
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
                      <article key={dealId} className="crm-deal-card" data-highlight={highlight}>
                        <div style={{ display: 'grid', gap: '0.125rem' }}>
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
    </div>
  );
}
