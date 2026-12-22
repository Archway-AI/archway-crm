'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { AlertTriangle, Kanban, List, Lock, ShieldCheck, Users } from 'lucide-react';
import { formatCurrencyCents, formatShortDate } from '@/lib/format';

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
          dealTitle: String(deal.title),
          targetStage: targetStageSlug,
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

  return (
    <div className="crm-page">
      {/* Calm control bar */}
      <div className="crm-section-head">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem' }}>
          <select
            aria-label="Select pipeline"
            className="crm-select"
            value={String(initialBoard.pipeline.slug)}
            onChange={(e) => router.push(`/pipeline?pipeline=${encodeURIComponent(e.target.value)}`)}
          >
            {initialBoard.availablePipelines.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>

          <span className="crm-pill crm-tabular">
            <span style={{ color: 'var(--ds-muted)' }}>Raw</span>
            <strong>{formatCurrencyCents(initialBoard.totals.rawCents, initialBoard.totals.currency)}</strong>
          </span>
          <span className="crm-pill crm-tabular">
            <span style={{ color: 'var(--ds-muted)' }}>Weighted</span>
            <strong>{formatCurrencyCents(initialBoard.totals.weightedCents, initialBoard.totals.currency)}</strong>
          </span>
          <span className="crm-muted">{initialBoard.totals.dealCount} deals</span>
        </div>

        <div className="crm-tabs" role="tablist" aria-label="Pipeline view mode">
          <button
            type="button"
            className="crm-tab"
            data-active={viewMode === 'board'}
            onClick={() => setViewMode('board')}
          >
            <Kanban size={13} style={{ display: 'inline', marginRight: 4 }} />
            Board
          </button>
          <button
            type="button"
            className="crm-tab"
            data-active={viewMode === 'list'}
            onClick={() => setViewMode('list')}
          >
            <List size={13} style={{ display: 'inline', marginRight: 4 }} />
            Compact List
          </button>
        </div>
      </div>

      {/* Structured Stage-Gate Blueprint violation or Action Ledger approval prompt */}
      {feedback && (
        <div className={feedback.kind === 'approval_required' ? 'crm-approval-callout' : 'crm-gate-callout'} role="alert">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem' }}>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              {feedback.kind === 'approval_required' ? <Lock size={15} /> : <AlertTriangle size={15} />}
              {feedback.kind === 'approval_required'
                ? `Action Ledger Approval Required — ${feedback.dealTitle} → ${feedback.targetStage}`
                : `Stage-Gate Blueprint Blocked — ${feedback.dealTitle} → ${feedback.targetStage}`}
            </strong>
            <button type="button" className="crm-btn crm-btn-ghost" onClick={() => setFeedback(null)}>
              Dismiss
            </button>
          </div>
          <div>{feedback.message}</div>
          {feedback.violations && feedback.violations.length > 0 && (
            <ul style={{ margin: '0.25rem 0 0 1.25rem', padding: 0 }}>
              {feedback.violations.map((v, i) => (
                <li key={i}>
                  {v.field ? <span className="crm-mono">{v.field}: </span> : null}
                  {v.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {viewMode === 'board' ? (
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

            return (
              <div key={String(st.slug)} className="crm-stage-col">
                <div className="crm-stage-head">
                  <div>
                    <div style={{ fontWeight: 600, fontSize: '0.9375rem' }}>{String(st.name)}</div>
                    <div className="crm-muted crm-num" style={{ fontSize: '0.75rem', marginTop: '0.125rem' }}>
                      {formatCurrencyCents(col.rawCents, initialBoard.totals.currency)} ·{' '}
                      {Math.round(Number(st.probability_bps ?? 0) / 100)}%
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                    {hasGate && (
                      <span
                        className={`crm-pill ${gate.requires_approval ? 'crm-pill-warn' : ''}`}
                        title={
                          gate.requires_approval
                            ? 'Stage requires Action Ledger approval warrant'
                            : 'Stage-Gate Blueprint active'
                        }
                      >
                        {gate.requires_approval ? <Lock size={11} /> : <ShieldCheck size={11} />}
                        Gate
                      </span>
                    )}
                    <span className="crm-pill crm-mono">{col.dealCount}</span>
                  </div>
                </div>

                {col.deals.length === 0 ? (
                  <div className="crm-muted" style={{ fontSize: '0.8125rem', padding: '0.75rem 0.25rem' }}>
                    No deals in {String(st.name)}
                  </div>
                ) : (
                  col.deals.map((deal) => (
                    <article key={String(deal.id)} className="crm-deal-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                        <Link
                          href={`/records/deal/${String(deal.id)}`}
                          style={{ fontWeight: 600, fontSize: '0.875rem', textDecoration: 'none' }}
                        >
                          {String(deal.title)}
                        </Link>
                      </div>

                      <div className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                        {String(deal.company_name ?? 'Unlinked company')}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                        <span className="crm-tabular" style={{ fontWeight: 600, fontSize: '0.9375rem' }}>
                          {formatCurrencyCents(Number(deal.amount_cents ?? 0), String(deal.currency ?? 'USD'))}
                        </span>
                        <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
                          Close {formatShortDate(deal.close_date ? String(deal.close_date) : null)}
                        </span>
                      </div>

                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                        {Boolean(deal.is_rotting) && (
                          <span className="crm-pill crm-pill-danger">
                            Rotting · {String(deal.days_in_stage)}d
                          </span>
                        )}
                        {Number(deal.linked_count ?? 0) > 0 && (
                          <span className="crm-pill">
                            <Users size={11} /> {String(deal.linked_count)}
                          </span>
                        )}
                        <span className="crm-muted" style={{ fontSize: '0.75rem', marginLeft: 'auto' }}>
                          {String(deal.owner_id ?? 'unassigned')}
                        </span>
                      </div>

                      <select
                        aria-label={`Move ${String(deal.title)} stage`}
                        className="crm-select"
                        style={{ minHeight: '2rem', fontSize: '0.75rem', padding: '0.25rem 2rem 0.25rem 0.625rem' }}
                        disabled={busyDealId === String(deal.id)}
                        value={String(deal.stage_slug)}
                        onChange={(e) => moveDealStage(deal, e.target.value)}
                      >
                        {stageList.map((s) => (
                          <option key={s.slug} value={s.slug}>
                            Stage: {s.name}
                          </option>
                        ))}
                      </select>
                    </article>
                  ))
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
                <th>Amount</th>
                <th>Weighted</th>
                <th>Close Date</th>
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
                    <span className="crm-pill">{String(deal.stage_slug)}</span>
                  </td>
                  <td className="crm-num">
                    {formatCurrencyCents(Number(deal.amount_cents ?? 0), String(deal.currency ?? 'USD'))}
                  </td>
                  <td className="crm-num crm-muted">
                    {formatCurrencyCents(Number(deal.weighted_cents ?? 0), String(deal.currency ?? 'USD'))}
                  </td>
                  <td className="crm-num">{formatShortDate(deal.close_date ? String(deal.close_date) : null)}</td>
                  <td>
                    {Boolean(deal.is_rotting) ? (
                      <span className="crm-pill crm-pill-danger">Rotting ({String(deal.days_in_stage)}d)</span>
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
