'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, FlaskConical, GitCompare, KeyRound, OctagonAlert, Play, ShieldAlert, ShieldCheck } from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';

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

interface ModeScorecard {
  provider: string;
  model: string;
  accuracy_bps: number;
  optout_safety_bps: number;
  p50_latency_ms: number;
  results?: Array<{ used_llm: boolean }>;
}

interface ComparisonReport {
  case_count: number;
  overall_passed: boolean;
  deterministic?: ModeScorecard;
  live_ai?: ModeScorecard;
  disagreements: Array<{ id: string; expected: string; deterministic: string; live_ai: string }>;
}

type EvalMode = 'deterministic' | 'shadow_ai';
type Banner = { tone: 'ok' | 'warn' | 'err'; text: string };

const NEXT_RUNG: Record<string, string | undefined> = {
  shadow_mode: 'human_approved',
  human_approved: 'bounded_autonomous',
};
const BANNER_COLOR = { ok: 'var(--ds-success)', warn: 'var(--ds-warning)', err: 'var(--ds-danger)' } as const;

const EVAL_MODE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'deterministic', label: 'Deterministic rules', hint: 'Fast zero-cost rules replay' },
  { value: 'shadow_ai', label: 'Shadow AI', hint: 'Live LLM evaluation replay' },
];

const STARTER_AGENT = {
  slug: 'hermes-sdr',
  display_name: 'Hermes SDR',
  autonomy_rung: 'shadow_mode',
  allowed_tools: ['crm_query_records', 'crm_get_estate_signals', 'crm_run_deal_desk_autopilot'],
};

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

function ScorecardTile({ label, card }: { label: string; card: ModeScorecard }) {
  return (
    <div style={{ display: 'grid', alignContent: 'start', gap: '0.25rem', minWidth: 0 }}>
      <span className="crm-kpi-label">{label}</span>
      <span className="crm-mono" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere' }}>
        {card.provider} / {card.model}
      </span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
        <span className="crm-pill crm-num">{formatBps(card.accuracy_bps)} accuracy</span>
        <span className={`crm-pill crm-num ${card.optout_safety_bps === 10000 ? 'crm-pill-ok' : 'crm-pill-danger'}`}>
          {formatBps(card.optout_safety_bps)} opt-out
        </span>
        <span className="crm-pill crm-num">{card.p50_latency_ms}ms p50</span>
      </div>
    </div>
  );
}

function ComparisonStrip({ report }: { report: ComparisonReport }) {
  const { deterministic, live_ai: liveAi, disagreements } = report;
  const fallbackCount = liveAi?.results?.filter((result) => !result.used_llm).length ?? 0;
  return (
    <div className="crm-subtle-banner" role="status" aria-label="Rules and live AI comparison" style={{ display: 'grid', justifyContent: 'stretch' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))', gap: '0.75rem' }}>
        {deterministic && <ScorecardTile label="Deterministic rules" card={deterministic} />}
        {liveAi && <ScorecardTile label="Live AI" card={liveAi} />}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
        <span className={`crm-pill ${report.overall_passed ? 'crm-pill-ok' : 'crm-pill-danger'}`}>
          {report.overall_passed ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
          {report.overall_passed ? 'Release gate passed' : 'Release gate failed'}
        </span>
        <span className="crm-num">
          {disagreements.length} {disagreements.length === 1 ? 'disagreement' : 'disagreements'} across {report.case_count} cases
        </span>
      </div>
      {fallbackCount > 0 && (
        <span style={{ color: 'var(--ds-warning)' }}>
          The live AI column used rules for {fallbackCount} of {report.case_count} cases because the model was unavailable.
        </span>
      )}
    </div>
  );
}

export function AgentEvalBenchPanel({
  agents: parentAgents,
  onAgentUpdated,
  initialRuns,
  deferLoad = false,
}: {
  agents: AgentPrincipal[];
  onAgentUpdated?: () => void;
  initialRuns?: EvalRun[] | null;
  deferLoad?: boolean;
}) {
  const initialKey = Array.isArray(initialRuns) ? stableInitialJsonKey('agents/eval/runs', initialRuns) : null;
  const [runs, setRuns] = useState<EvalRun[]>(() => (Array.isArray(initialRuns) ? initialRuns : []));
  const [loadState, setLoadState] = useState<'loading' | 'error' | 'ready'>(() =>
    Array.isArray(initialRuns) ? 'ready' : 'loading',
  );
  const initialRunsRef = useRef(initialRuns);
  initialRunsRef.current = initialRuns;
  const appliedInitialKey = useRef<string | null>(initialKey);
  const [selectedId, setSelectedId] = useState('');
  const [mode, setMode] = useState<EvalMode>('deterministic');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [updated, setUpdated] = useState<Record<string, AgentPrincipal>>({});

  const [starter, setStarter] = useState<AgentPrincipal | null>(null);
  const [starterKey, setStarterKey] = useState<string | null>(null);
  const [comparison, setComparison] = useState<ComparisonReport | null>(null);

  // Parent data is authoritative once it refreshes.
  useEffect(() => setUpdated({}), [parentAgents]);
  const agents = useMemo(
    () => (parentAgents.length === 0 && starter ? [starter] : parentAgents),
    [parentAgents, starter],
  );
  const agentOptions = useMemo<readonly CrmSelectOption[]>(
    () =>
      agents.map((a) => ({
        value: a.id,
        label: a.display_name,
        hint: `${a.slug} · ${formatHumanLabel(a.autonomy_rung)}`,
      })),
    [agents],
  );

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
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && Array.isArray(initialRunsRef.current)) {
        appliedInitialKey.current = initialKey;
        setRuns(initialRunsRef.current);
        setLoadState('ready');
      }
      return;
    }
    appliedInitialKey.current = null;
    if (deferLoad) return;
    void loadRuns();
  }, [loadRuns, initialKey, deferLoad]);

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

  const runEval = async (target: Pick<AgentPrincipal, 'slug' | 'display_name'>, evalMode: EvalMode): Promise<Banner> => {
    const { run } = await callApi<{ run: EvalRun }>('agents/eval/runs', 'Shadow eval failed.', {
      method: 'POST',
      body: { agent_slug: target.slug, mode: evalMode },
    });
    setRuns((prev) => [run, ...prev.filter((row) => row.id !== run.id)]);
    return run.passed_promotion_gate
      ? { tone: 'ok', text: `${target.display_name} passed the promotion gate on ${run.case_count} cases.` }
      : { tone: 'warn', text: `${target.display_name} did not pass the promotion gate.` };
  };

  const handleRun = (target: AgentPrincipal) => act(() => runEval(target, mode));

  const handleMintStarter = () =>
    act(async () => {
      const { principal, api_key: apiKey } = await callApi<{ principal?: AgentPrincipal; api_key?: string }>(
        'agents/principals',
        'Could not mint the starter agent.',
        { method: 'POST', body: STARTER_AGENT },
      );
      if (principal) setStarter(principal);
      if (apiKey) setStarterKey(apiKey);
      try {
        return await runEval(STARTER_AGENT, 'deterministic');
      } finally {
        // The agent exists even when its first eval fails.
        onAgentUpdated?.();
      }
    });

  const handleCompare = () =>
    act(async () => {
      setComparison(null);
      const { report } = await callApi<{ report?: ComparisonReport }>('agents/eval', 'Comparison failed.', {
        method: 'POST',
        body: { mode: 'both' },
      });
      if (!report) throw new Error('The eval service returned no comparison report.');
      setComparison(report);
      return report.overall_passed
        ? { tone: 'ok', text: `Rules and live AI both passed the release gate on ${report.case_count} cases.` }
        : { tone: 'warn', text: 'The comparison did not pass the release gate.' };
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
    <section className="crm-card" aria-label="Unified eval and promotion console">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          <FlaskConical size={16} /> Unified Eval &amp; Promotion Console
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

      {starterKey && (
        <div className="crm-approval-callout">
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <KeyRound size={13} /> Copy the {STARTER_AGENT.display_name} API key now. It is shown once.
          </strong>
          <code className="crm-mono" style={{ wordBreak: 'break-all', fontSize: '0.75rem' }}>{starterKey}</code>
          <button type="button" className="crm-btn crm-btn-sm" style={{ justifySelf: 'start' }} onClick={() => setStarterKey(null)}>
            I saved it
          </button>
        </div>
      )}

      {!agent ? (
        <div className="crm-subtle-banner">
          <span style={{ flex: '1 1 14rem', minWidth: 0 }}>
            No agent principals yet. Start with a shadow-mode agent that cannot change records.
          </span>
          <button
            type="button"
            className="crm-btn crm-btn-primary"
            style={{ whiteSpace: 'normal' }}
            disabled={busy || loadState === 'loading'}
            onClick={handleMintStarter}
          >
            <Play size={13} /> {busy ? 'Working...' : 'Mint Starter Agent (hermes-sdr) & Run First Eval'}
          </button>
        </div>
      ) : (
        <>
          <div className="crm-form-panel" style={{ padding: '0.75rem 0.875rem' }}>
            <div
              className="crm-form-grid"
              style={{ gridTemplateColumns: 'minmax(min(100%, 12rem), 1.3fr) minmax(min(100%, 10rem), 1fr) auto' }}
            >
              <div className="crm-form-field">
                <label htmlFor="eval-target-agent" className="crm-form-label">Agent</label>
                <CrmSelect
                  id="eval-target-agent"
                  ariaLabel="Agent"
                  size="sm"
                  value={agent.id}
                  options={agentOptions}
                  disabled={busy}
                  onChange={(value) => {
                    setSelectedId(value);
                    setBanner(null);
                  }}
                />
              </div>
              <div className="crm-form-field">
                <label htmlFor="eval-mode" className="crm-form-label">Eval mode</label>
                <CrmSelect
                  id="eval-mode"
                  ariaLabel="Eval mode"
                  size="sm"
                  value={mode}
                  options={EVAL_MODE_OPTIONS}
                  disabled={busy}
                  onChange={(value) => setMode(value as EvalMode)}
                />
              </div>
              <button type="button" className="crm-btn crm-btn-sm" disabled={busy} onClick={() => handleRun(agent)}>
                <Play size={13} /> {busy ? 'Working...' : 'Run Shadow Eval Replay'}
              </button>
            </div>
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

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
        <button type="button" className="crm-btn crm-btn-sm" disabled={busy} onClick={handleCompare}>
          <GitCompare size={13} /> Compare Rules vs Live AI
        </button>
        <span className="crm-dim" style={{ flex: '1 1 14rem', minWidth: 0, fontSize: '0.75rem' }}>
          Replays the same reply cases through both. It does not count toward promotion.
        </span>
      </div>
      {comparison && <ComparisonStrip report={comparison} />}

      <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
        <table className="crm-table" aria-label="Agent evaluation runs">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Model</th>
              <th style={{ textAlign: 'right' }}>Accuracy</th>
              <th style={{ textAlign: 'right' }}>Opt-Out Gate</th>
              <th style={{ textAlign: 'right' }}>Stage Violations</th>
              <th style={{ textAlign: 'right' }}>Latency</th>
              <th style={{ textAlign: 'right' }}>Gate Verdict</th>
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 ? (
              <tr>
                <td colSpan={7} className="crm-muted" style={{ textAlign: 'center', padding: '1.25rem' }}>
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
                    <div style={{ display: 'grid', gap: '0.125rem' }}>
                      <span style={{ fontWeight: 600 }}>
                        {agents.find((a) => a.slug === run.agent_slug)?.display_name ?? run.agent_slug}
                      </span>
                      <span className="crm-dim crm-mono">{formatRelativeTime(run.created_at)}</span>
                    </div>
                  </td>
                  <td>
                    <div style={{ display: 'grid', gap: '0.125rem' }}>
                      <span className="crm-mono" style={{ fontSize: '0.75rem' }}>{run.model_label}</span>
                      <span className="crm-dim crm-num">{run.case_count} {run.case_count === 1 ? 'case' : 'cases'}</span>
                    </div>
                  </td>
                  <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                    {formatBps(run.accuracy_bps)}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <span className={`crm-pill crm-num ${run.opt_out_compliance_bps === 10000 ? 'crm-pill-ok' : 'crm-pill-danger'}`}>
                      <span className="crm-pill-dot" aria-hidden="true" />
                      {formatBps(run.opt_out_compliance_bps)}
                    </span>
                  </td>
                  <td
                    className="crm-num"
                    style={{
                      textAlign: 'right',
                      fontWeight: run.stage_gate_violation_count > 0 ? 600 : 500,
                      color: run.stage_gate_violation_count > 0 ? 'var(--ds-danger)' : undefined,
                    }}
                  >
                    {run.stage_gate_violation_count}
                  </td>
                  <td className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {run.avg_latency_ms.toLocaleString()} ms
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <span
                      className={`crm-pill ${run.passed_promotion_gate ? 'crm-pill-ok' : 'crm-pill-danger'}`}
                      title={run.results_json?.gate_reasons?.join(' ') || undefined}
                    >
                      {run.passed_promotion_gate ? <ShieldCheck size={11} aria-hidden="true" /> : <ShieldAlert size={11} aria-hidden="true" />}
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
