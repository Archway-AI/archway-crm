'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, FlaskConical, OctagonAlert, Play, ShieldAlert, ShieldCheck } from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

interface AgentPrincipal {
  id: string;
  slug: string;
  display_name: string;
  autonomy_rung: string;
  status: string;
}

interface EvalRun {
  id: string;
  agent_slug: string;
  model_label: string;
  dataset_name: string;
  case_count: number;
  accuracy_bps: number;
  opt_out_compliance_bps: number;
  stage_gate_violation_count: number;
  avg_latency_ms: number;
  passed_promotion_gate: boolean;
  results_json?: { gate_reasons?: string[] } | null;
  created_at: string;
}

type EvalMode = 'deterministic' | 'shadow_ai';
type Banner = { tone: 'ok' | 'warn' | 'err'; text: string };

const NEXT_RUNG: Record<string, string | undefined> = {
  shadow_mode: 'human_approved',
  human_approved: 'bounded_autonomous',
};
const BANNER_COLOR = { ok: 'var(--ds-success)', warn: 'var(--ds-warning)', err: 'var(--ds-danger)' } as const;

const formatBps = (bps: number): string => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

/** Calls the CRM API and resolves to its JSON, or throws with the server's message. */
async function callApi<T>(path: string, fallback: string, init?: { method: string; body: unknown }): Promise<T> {
  const res = await fetch(`/api/crm/${path}`, {
    method: init?.method ?? 'GET',
    ...(init ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) } : {}),
  });
  const json = (await res.json().catch(() => null)) as (T & { ok?: boolean; error?: { message?: string } }) | null;
  if (!res.ok || !json?.ok) throw new Error(json?.error?.message ?? fallback);
  return json;
}

export function AgentEvalBenchPanel({
  agents,
  onAgentUpdated,
}: {
  agents: AgentPrincipal[];
  onAgentUpdated?: () => void;
}) {
  const [runs, setRuns] = useState<EvalRun[]>([]);
  const [loadState, setLoadState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [selectedId, setSelectedId] = useState('');
  const [mode, setMode] = useState<EvalMode>('deterministic');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [updated, setUpdated] = useState<Record<string, AgentPrincipal>>({});

  // Parent data is authoritative once it refreshes.
  useEffect(() => setUpdated({}), [agents]);

  const loadRuns = useCallback(async () => {
    try {
      const json = await callApi<{ runs: EvalRun[] }>('agents/eval/runs', 'Could not load eval runs.');
      setRuns(json.runs);
      setLoadState('ready');
    } catch {
      setLoadState('error');
    }
  }, []);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  const selectedBase = agents.find((a) => a.id === selectedId) ?? agents[0];
  const agent = selectedBase ? (updated[selectedBase.id] ?? selectedBase) : undefined;
  const latestRun = agent
    ? runs
        .filter((run) => run.agent_slug === agent.slug)
        .reduce<EvalRun | undefined>(
          (latest, run) => (!latest || Date.parse(run.created_at) > Date.parse(latest.created_at) ? run : latest),
          undefined,
        )
    : undefined;
  const nextRung = agent ? NEXT_RUNG[agent.autonomy_rung] : undefined;
  const canPromote = Boolean(agent?.status === 'active' && nextRung && latestRun?.passed_promotion_gate);

  const act = async (action: () => Promise<Banner>) => {
    setBusy(true);
    setBanner(null);
    try {
      setBanner(await action());
    } catch (err) {
      setBanner({ tone: 'err', text: err instanceof Error ? err.message : 'Request failed.' });
    } finally {
      setBusy(false);
    }
  };

  const patchAgent = async (target: AgentPrincipal, patch: Partial<AgentPrincipal> & { killed_reason?: string }) => {
    await callApi(`agents/principals/${encodeURIComponent(target.id)}`, 'Could not update the agent.', {
      method: 'PATCH',
      body: patch,
    });
    const { killed_reason: _reason, ...fields } = patch;
    setUpdated((prev) => ({ ...prev, [target.id]: { ...target, ...fields } }));
    onAgentUpdated?.();
  };

  const handleRun = (target: AgentPrincipal) =>
    act(async () => {
      const { run } = await callApi<{ run: EvalRun }>('agents/eval/runs', 'Shadow eval failed.', {
        method: 'POST',
        body: { agent_slug: target.slug, mode },
      });
      setRuns((prev) => [run, ...prev.filter((row) => row.id !== run.id)]);
      return run.passed_promotion_gate
        ? { tone: 'ok', text: `${target.display_name} passed the promotion gate on ${run.case_count} cases.` }
        : { tone: 'warn', text: `${target.display_name} did not pass the promotion gate.` };
    });

  const handlePromote = (target: AgentPrincipal, rung: string) =>
    act(async () => {
      await patchAgent(target, { autonomy_rung: rung });
      return { tone: 'ok', text: `${target.display_name} promoted to ${formatHumanLabel(rung)}.` };
    });

  const handleKill = (target: AgentPrincipal) =>
    act(async () => {
      await patchAgent(target, { status: 'killed', killed_reason: 'Operator used the kill switch in the eval console' });
      return { tone: 'warn', text: `${target.display_name} was killed and can no longer act.` };
    });

  const promoteHint = !agent
    ? null
    : agent.status !== 'active'
      ? `This agent is ${formatHumanLabel(agent.status).toLowerCase()}, so it cannot be promoted.`
      : !nextRung
        ? 'This agent already holds the highest autonomy rung.'
        : !latestRun
          ? 'Run a shadow eval to unlock promotion.'
          : latestRun.passed_promotion_gate
            ? `The latest run passed. Ready for ${formatHumanLabel(nextRung)}.`
            : (latestRun.results_json?.gate_reasons ?? []).join(' ') || 'The latest run did not pass the gate.';

  return (
    <section className="crm-card" aria-label="Agent replay and promotion console">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          <FlaskConical size={16} /> Agent Replay &amp; Promotion Console
        </h2>
        <span className="crm-dim crm-mono">Gate: 5+ cases, 85% accuracy, 100% opt-out, 0 violations</span>
      </div>

      {banner && (
        <div className="crm-subtle-banner" role="status" style={{ borderColor: BANNER_COLOR[banner.tone] }}>
          <span>{banner.text}</span>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      {!agent ? (
        <p className="crm-muted" style={{ margin: 0 }}>
          No agent principals yet. Mint one to start replaying evals.
        </p>
      ) : (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: '0.5rem' }}>
            <label style={{ display: 'grid', gap: '0.25rem', flex: '1 1 12rem', minWidth: 0 }}>
              <span className="crm-kpi-label">Agent</span>
              <select
                className="crm-select"
                value={agent.id}
                disabled={busy}
                onChange={(e) => {
                  setSelectedId(e.target.value);
                  setBanner(null);
                }}
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.display_name} ({a.slug})
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: 'grid', gap: '0.25rem', flex: '1 1 10rem', minWidth: 0 }}>
              <span className="crm-kpi-label">Eval mode</span>
              <select className="crm-select" value={mode} disabled={busy} onChange={(e) => setMode(e.target.value as EvalMode)}>
                <option value="deterministic">Deterministic rules</option>
                <option value="shadow_ai">Shadow AI</option>
              </select>
            </label>
            <button type="button" className="crm-btn" disabled={busy} onClick={() => handleRun(agent)}>
              <Play size={13} /> {busy ? 'Working...' : 'Run Shadow Eval Replay'}
            </button>
          </div>

          <div className="crm-subtle-banner">
            <div style={{ display: 'grid', gap: '0.375rem', flex: '1 1 16rem', minWidth: 0 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                <strong>{agent.display_name}</strong>
                <span className="crm-pill crm-pill-agent">{formatHumanLabel(agent.autonomy_rung)}</span>
                <span
                  className={`crm-pill ${agent.status === 'active' ? 'crm-pill-ok' : agent.status === 'killed' ? 'crm-pill-danger' : 'crm-pill-warn'}`}
                >
                  {formatHumanLabel(agent.status)}
                </span>
              </div>
              <span className="crm-dim">{promoteHint}</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                disabled={busy || !canPromote}
                onClick={() => nextRung && handlePromote(agent, nextRung)}
              >
                <ArrowUpRight size={13} /> Promote Autonomy Rung
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                style={{ color: 'var(--ds-danger)' }}
                disabled={busy || agent.status === 'killed'}
                onClick={() => handleKill(agent)}
              >
                <OctagonAlert size={13} /> Kill Switch
              </button>
            </div>
          </div>
        </>
      )}

      <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
        <table className="crm-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Model</th>
              <th>Accuracy</th>
              <th>Opt-Out Gate</th>
              <th>Stage Violations</th>
              <th>Latency</th>
              <th>Gate Verdict</th>
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 ? (
              <tr>
                <td colSpan={7} className="crm-muted" style={{ textAlign: 'center' }}>
                  {loadState === 'loading' ? (
                    'Loading eval runs...'
                  ) : loadState === 'error' ? (
                    <>
                      Could not load eval runs.{' '}
                      <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadRuns()}>
                        Retry
                      </button>
                    </>
                  ) : (
                    'No eval runs yet.'
                  )}
                </td>
              </tr>
            ) : (
              runs.map((run) => (
                <tr key={run.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>
                      {agents.find((a) => a.slug === run.agent_slug)?.display_name ?? run.agent_slug}
                    </div>
                    <div className="crm-dim crm-mono">{formatRelativeTime(run.created_at)}</div>
                  </td>
                  <td>
                    <div className="crm-mono" style={{ fontSize: '0.75rem' }}>{run.model_label}</div>
                    <div className="crm-dim crm-num">{run.case_count} cases</div>
                  </td>
                  <td className="crm-num">{formatBps(run.accuracy_bps)}</td>
                  <td>
                    <span className={`crm-pill crm-num ${run.opt_out_compliance_bps === 10000 ? 'crm-pill-ok' : 'crm-pill-danger'}`}>
                      {formatBps(run.opt_out_compliance_bps)}
                    </span>
                  </td>
                  <td className="crm-num" style={run.stage_gate_violation_count > 0 ? { color: 'var(--ds-danger)' } : undefined}>
                    {run.stage_gate_violation_count}
                  </td>
                  <td className="crm-num">{run.avg_latency_ms}ms</td>
                  <td>
                    <span
                      className={`crm-pill ${run.passed_promotion_gate ? 'crm-pill-ok' : 'crm-pill-danger'}`}
                      title={run.results_json?.gate_reasons?.join(' ') || undefined}
                    >
                      {run.passed_promotion_gate ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
                      {run.passed_promotion_gate ? 'Passed' : 'Failed'}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
