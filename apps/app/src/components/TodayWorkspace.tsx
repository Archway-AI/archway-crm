'use client';

import Link from 'next/link';
import { useState } from 'react';
import {
  AutonomyLadderBadge,
  DecisionCard,
  DeclineReasonPicker,
  ExecutiveAwarenessList,
  ImpactPreview,
  type DeclineReasonCode,
  type ExecutiveAwarenessRow,
} from '@archwayai/ui/decision';
import { CheckCircle2, Circle, Plus } from 'lucide-react';
import { formatCurrencyCents, formatRelativeTime, formatShortDate } from '@/lib/format';

interface TodayData {
  source: 'live' | 'preview';
  generatedAt: string;
  summary: {
    openDealsCount: number;
    openPipelineCents: number;
    weightedPipelineCents: number;
    rottingDealsCount: number;
    openTasksCount: number;
    pendingDecisionsCount: number;
    currency: string;
  };
  pendingQuotes: Array<Record<string, unknown>>;
  rottingDeals: Array<Record<string, unknown>>;
  openTasks: Array<Record<string, unknown>>;
  recentActivities: Array<Record<string, unknown>>;
}

export function TodayWorkspace({ initialData }: { initialData: TodayData }) {
  const [quotes, setQuotes] = useState(initialData.pendingQuotes);
  const [rottingDeals, setRottingDeals] = useState(initialData.rottingDeals);
  const [tasks, setTasks] = useState(initialData.openTasks);
  const [decliningId, setDecliningId] = useState<string | null>(null);
  const [declineCode, setDeclineCode] = useState<DeclineReasonCode | undefined>();
  const [declineNote, setDeclineNote] = useState('');
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const { summary } = initialData;

  const approveQuote = async (quote: Record<string, unknown>) => {
    const qid = String(quote.id);
    const dealId = String(quote.deal_id);
    setStatusNote(null);
    await fetch('/api/crm/activities', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        object_slug: 'deal',
        record_id: dealId,
        kind: 'note',
        summary: `Approved Quote v${quote.version_num} (${formatCurrencyCents(Number(quote.total_cents ?? 0), String(quote.currency ?? 'USD'))}) for governed send`,
      }),
    }).catch(() => {});
    setQuotes((prev) => prev.filter((q) => String(q.id) !== qid));
    setStatusNote(`Quote v${quote.version_num} queued for Action Ledger warrant issuance.`);
  };

  const submitDecline = async (quote: Record<string, unknown>) => {
    const qid = String(quote.id);
    const dealId = String(quote.deal_id);
    await fetch('/api/crm/activities', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        object_slug: 'deal',
        record_id: dealId,
        kind: 'note',
        summary: `Declined Quote v${quote.version_num} (${declineCode ?? 'changes_requested'}): ${declineNote || 'Revise pricing/terms'}`,
      }),
    }).catch(() => {});
    setQuotes((prev) => prev.filter((q) => String(q.id) !== qid));
    setDecliningId(null);
    setDeclineCode(undefined);
    setDeclineNote('');
    setStatusNote(`Recorded decline feedback for Quote v${quote.version_num}.`);
  };

  const scheduleRottingFollowUp = async (deal: Record<string, unknown>) => {
    const dealId = String(deal.id);
    const title = `Unblock ${String(deal.title)} (${String(deal.days_in_stage)}d in ${String(deal.stage_name ?? deal.stage_slug)})`;
    const res = await fetch('/api/crm/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        object_slug: 'deal',
        record_id: dealId,
        title,
        priority: 'high',
        due_at: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      }),
    }).catch(() => null);
    const json = res && res.ok ? ((await res.json()) as { task?: Record<string, unknown> }) : null;
    setTasks((prev) => [
      json?.task ?? {
        id: `local-${Date.now()}`,
        object_slug: 'deal',
        record_id: dealId,
        title,
        priority: 'high',
        status: 'open',
        due_at: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      },
      ...prev,
    ]);
    setRottingDeals((prev) => prev.filter((d) => String(d.id) !== dealId));
    setStatusNote(`Follow-up task added for ${String(deal.title)}.`);
  };

  const toggleTaskDone = async (taskId: string) => {
    await fetch(`/api/crm/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'completed' }),
    }).catch(() => {});
    setTasks((prev) => prev.filter((t) => String(t.id) !== taskId));
  };

  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTaskTitle.trim();
    if (!title) return;
    setNewTaskTitle('');
    const res = await fetch('/api/crm/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, priority: 'normal' }),
    }).catch(() => null);
    const json = res && res.ok ? ((await res.json()) as { task?: Record<string, unknown> }) : null;
    setTasks((prev) => [
      json?.task ?? { id: `local-${Date.now()}`, title, priority: 'normal', status: 'open' },
      ...prev,
    ]);
  };

  const awarenessRows: ExecutiveAwarenessRow[] = initialData.recentActivities.slice(0, 8).map((a) => ({
    id: String(a.id),
    timeLabel: formatRelativeTime(String(a.occurred_at)),
    actorLabel: `${String(a.actor_kind)} · ${String(a.actor_id)}`,
    summary: String(a.summary),
    inspectHref: `/records/${String(a.object_slug)}/${String(a.record_id)}`,
  }));

  return (
    <div className="crm-page">
      {initialData.source === 'preview' && (
        <div className="crm-subtle-banner">
          <span>
            Showing sample B2B workspace dataset. Set <span className="crm-mono">CRM_API_URL</span> to connect live
            Postgres 18 <span className="crm-mono">FORCE RLS</span> records.
          </span>
          <AutonomyLadderBadge rung="human_approved" acceptanceRatePct={96} />
        </div>
      )}

      {statusNote && (
        <div className="crm-subtle-banner" style={{ borderColor: 'var(--ds-success)', color: 'var(--ds-foreground)' }}>
          <span>{statusNote}</span>
          <button type="button" className="crm-btn crm-btn-ghost" onClick={() => setStatusNote(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Calm integer-cents summary strip */}
      <section className="crm-kpi-strip" aria-label="Pipeline summary">
        <div className="crm-kpi-card">
          <span className="crm-kpi-label">Open Pipeline</span>
          <span className="crm-kpi-value">
            {formatCurrencyCents(summary.openPipelineCents, summary.currency)}
          </span>
          <span className="crm-kpi-sub">{summary.openDealsCount} active B2B deals</span>
        </div>
        <div className="crm-kpi-card">
          <span className="crm-kpi-label">Weighted Forecast</span>
          <span className="crm-kpi-value">
            {formatCurrencyCents(summary.weightedPipelineCents, summary.currency)}
          </span>
          <span className="crm-kpi-sub">Stage-probability weighted</span>
        </div>
        <div className="crm-kpi-card">
          <span className="crm-kpi-label">Needs Decision</span>
          <span className="crm-kpi-value">{quotes.length + rottingDeals.length}</span>
          <span className="crm-kpi-sub">
            {quotes.length} quote approval · {rottingDeals.length} rotting alert
          </span>
        </div>
        <div className="crm-kpi-card">
          <span className="crm-kpi-label">Open Tasks</span>
          <span className="crm-kpi-value">{tasks.length}</span>
          <span className="crm-kpi-sub">SLA &amp; deal follow-ups</span>
        </div>
      </section>

      <div className="crm-today-grid">
        {/* Left: Needs Your Decision (Action Ledger Decision Cards) */}
        <section className="crm-section" aria-label="Needs your decision">
          <div className="crm-section-head">
            <h2>Needs your decision</h2>
            <Link href="/pipeline" className="crm-btn">
              Open Pipeline →
            </Link>
          </div>

          {quotes.length === 0 && rottingDeals.length === 0 ? (
            <div className="crm-card">
              <p className="crm-muted" style={{ margin: 0 }}>
                Inbox clear. Every deal stage and versioned quote is governed and up to date.
              </p>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: '1rem' }}>
              {quotes.map((q) => {
                const qid = String(q.id);
                const amount = formatCurrencyCents(Number(q.total_cents ?? 0), String(q.currency ?? 'USD'));
                return (
                  <div key={qid} style={{ display: 'grid', gap: '0.5rem' }}>
                    <DecisionCard
                      eyebrow={`Quote v${String(q.version_num)} · ${String(q.company_name ?? 'B2B Account')}`}
                      urgencyLabel="Action Ledger Gate"
                      highRisk
                      headline={`Issue ${amount} quote to ${String(q.recipient_email ?? 'buyer')}`}
                      artifact={
                        <ImpactPreview
                          scopeLabel={String(q.deal_title ?? q.title)}
                          metrics={[
                            { label: 'Quote Total', value: amount, tone: 'positive' },
                            { label: 'Version', value: `v${String(q.version_num)}`, tone: 'neutral' },
                            { label: 'Deal Stage', value: String(q.stage_slug ?? 'proposal'), tone: 'neutral' },
                            { label: 'Mail Lane', value: 'Lane 2 Transactional', tone: 'neutral' },
                          ]}
                          notice="Cold outbound is hard-blocked on Lane 2; send executes only with a verified warrant."
                        />
                      }
                      trustLine="Syncs total to deal and records an immutable Action Ledger receipt."
                      primaryLabel="Approve & queue send"
                      onPrimary={() => approveQuote(q)}
                      declineLabel="Request changes"
                      onDecline={() => setDecliningId(decliningId === qid ? null : qid)}
                      detailsHref={`/records/deal/${String(q.deal_id)}`}
                    />
                    {decliningId === qid && (
                      <DeclineReasonPicker
                        selected={declineCode}
                        onSelect={setDeclineCode}
                        noteValue={declineNote}
                        onNoteChange={setDeclineNote}
                        onSubmit={() => submitDecline(q)}
                        onCancel={() => setDecliningId(null)}
                      />
                    )}
                  </div>
                );
              })}

              {rottingDeals.map((deal) => {
                const amount = formatCurrencyCents(Number(deal.amount_cents ?? 0), String(deal.currency ?? 'USD'));
                return (
                  <DecisionCard
                    key={String(deal.id)}
                    eyebrow={`Pipeline Risk · ${String(deal.company_name ?? 'Account')}`}
                    urgencyLabel={`${String(deal.days_in_stage)}d in ${String(deal.stage_name ?? deal.stage_slug)}`}
                    headline={`${String(deal.title)} exceeded ${String(deal.rotting_days)}d stage SLA`}
                    artifact={
                      <ImpactPreview
                        scopeLabel="Deal Velocity Check"
                        metrics={[
                          { label: 'Deal Value', value: amount, tone: 'warning' },
                          { label: 'Days In Stage', value: `${String(deal.days_in_stage)}d`, delta: `SLA ${String(deal.rotting_days)}d`, tone: 'danger' },
                          { label: 'Target Close', value: formatShortDate(String(deal.close_date ?? '')), tone: 'neutral' },
                        ]}
                        exceptionsCount={1}
                        exceptionsLabel="No stage advancement past configured rotting threshold"
                      />
                    }
                    trustLine="Creating a follow-up task assigns ownership without mutating forecast stage."
                    primaryLabel="Create 24h follow-up task"
                    onPrimary={() => scheduleRottingFollowUp(deal)}
                    detailsHref={`/records/deal/${String(deal.id)}`}
                  />
                );
              })}
            </div>
          )}
        </section>

        {/* Right: Open Tasks + Executive Awareness Log */}
        <div style={{ display: 'grid', gap: '1.5rem' }}>
          <section className="crm-section" aria-label="Open tasks">
            <div className="crm-section-head">
              <h2>Open tasks</h2>
              <span className="crm-pill crm-mono">{tasks.length}</span>
            </div>

            <div className="crm-card">
              <form onSubmit={handleAddTask} style={{ display: 'flex', gap: '0.5rem' }}>
                <input
                  className="crm-input"
                  style={{ flex: 1 }}
                  placeholder="Add a quick follow-up task..."
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                />
                <button type="submit" className="crm-btn">
                  <Plus size={14} /> Add
                </button>
              </form>

              {tasks.length === 0 ? (
                <p className="crm-muted" style={{ margin: 0 }}>
                  All tasks completed.
                </p>
              ) : (
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  {tasks.map((t) => (
                    <div
                      key={String(t.id)}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: '0.625rem',
                        paddingTop: '0.5rem',
                        borderTop: '1px solid var(--ds-line)',
                      }}
                    >
                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost"
                        style={{ padding: '0.125rem', minHeight: 'auto' }}
                        aria-label={`Complete task ${String(t.title)}`}
                        onClick={() => toggleTaskDone(String(t.id))}
                      >
                        {t.status === 'completed' ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                      </button>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: '0.875rem', fontWeight: 500 }}>{String(t.title)}</div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.25rem', fontSize: '0.75rem' }}>
                          <span
                            className={`crm-pill ${
                              t.priority === 'urgent'
                                ? 'crm-pill-danger'
                                : t.priority === 'high'
                                  ? 'crm-pill-warn'
                                  : ''
                            }`}
                          >
                            {String(t.priority ?? 'normal')}
                          </span>
                          {Boolean(t.due_at) && <span className="crm-muted">Due {formatShortDate(String(t.due_at))}</span>}
                          {Boolean(t.object_slug && t.record_id) && (
                            <Link
                              href={`/records/${String(t.object_slug)}/${String(t.record_id)}`}
                              style={{ color: 'var(--ds-brand)', textDecoration: 'none' }}
                            >
                              Open record →
                            </Link>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="crm-section" aria-label="Agent and Flow awareness">
            {awarenessRows.length > 0 ? (
              <ExecutiveAwarenessList title="Agent & Flow awareness" rows={awarenessRows} />
            ) : (
              <div className="crm-card">
                <div className="crm-kpi-label">Agent &amp; Flow awareness</div>
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                  No recent agent or automation activity yet. Governed Flow runs and CRM actions appear here automatically.
                </p>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
