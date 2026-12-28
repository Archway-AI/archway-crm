'use client';

import { useSettingsReview } from './SettingsReview';
import { SettingsLoading } from './SettingsRows';
import {PageActions} from '@archwayai/ui/frame';
import { Button, DataTable } from '@archwayai/ui/ui';
import { agentStep, stepQuestion } from './agent-access';
import { formatShortDate } from '@/lib/format';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';

interface AgentPrincipal {
  agent_profile?: string;
  id: string;
  slug: string;
  display_name: string;
  autonomy_rung: string;
  allowed_tools_json?: string[];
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
  results_json?: { optout_total?: number; gate_reasons?: string[] } | null;
  created_at: string;
}

interface ModeScorecard {
  provider: string;
  model: string;
  accuracy_bps: number;
  optout_safety_bps: number | null;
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
  { value: 'deterministic', label: 'With rules', hint: 'Fast zero-cost rules replay' },
  { value: 'shadow_ai', label: 'With the live model', hint: 'Live LLM evaluation replay' },
];

const STARTER_AGENT = {
  slug: 'hermes-sdr',
  display_name: 'Hermes SDR',
  autonomy_rung: 'shadow_mode',
  allowed_tools: ['crm_query_records', 'crm_get_estate_signals', 'crm_run_deal_desk_autopilot'],
};

// The evaluator rounds to the nearest basis point. Reject ambiguous or inconsistent counts.
export function passingCases(total: number | undefined, rate: number | null) {
  if (total===0 || rate==null) return '—';
  if (total && Number.isInteger(total) && total>0 && total<=10000 && rate>=0 && rate<=10000) {
    const count=Math.round(total*rate/10000);
    if (Math.round(count*10000/total)===rate) return count+' of '+total;
  }
  return formatBps(rate);
}

const optOutRate = (run: EvalRun) => run.results_json?.optout_total === 0
  ? '—' : formatBps(run.opt_out_compliance_bps);
const roundedAccuracy = (bps: number | null) => bps == null ? '—' :
  bps < 8500 && bps >= 8450 || bps < 10000 && bps >= 9950 ? formatBps(bps) : Math.round(bps / 100) + '%';
const formatBps = (bps: number | null): string => bps == null ? '—' : `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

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
    <div
      className="crm-subtle-banner"
      role="status"
      aria-label="Rules and live AI comparison"
      style={{ display: 'grid', justifyContent: 'stretch' }}
    >
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))',
          gap: '0.75rem',
        }}
      >
        {deterministic && <ScorecardTile label="With rules" card={deterministic} />}
        {liveAi && <ScorecardTile label="Live AI" card={liveAi} />}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
        <span className={`crm-pill ${report.overall_passed ? 'crm-pill-ok' : 'crm-pill-danger'}`}>
          {report.overall_passed ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
          {report.overall_passed ? 'Release gate passed' : 'Release gate failed'}
        </span>
        <span className="crm-num">
          {disagreements.length} {disagreements.length === 1 ? 'disagreement' : 'disagreements'} across{' '}
          {report.case_count} cases
        </span>
      </div>
      {fallbackCount > 0 && (
        <span style={{ color: 'var(--ds-warning)' }}>
          The live AI column used rules for {fallbackCount} of {report.case_count} cases because the model was
          unavailable.
        </span>
      )}
    </div>
  );
}

export function AgentEvalBenchPanel({
  agents: parentAgents,
  initialAgent,
  onAgentUpdated,
  onResume, accessBusy,
  initialRuns,
  deferLoad = false,
}: {
  agents: AgentPrincipal[];
  initialAgent?: string;
  onAgentUpdated?: () => void;
  onResume?: (id:string)=>void;
  accessBusy?:boolean;
  initialRuns?: EvalRun[] | null;
  deferLoad?: boolean;
}) {
  const initialKey = Array.isArray(initialRuns) ? stableInitialJsonKey('agents/eval/runs', initialRuns) : null;
  const { review, dialog } = useSettingsReview();
  const [runs, setRuns] = useState<EvalRun[]>(() => (Array.isArray(initialRuns) ? initialRuns : []));
  const [loadState, setLoadState] = useState<'loading' | 'error' | 'ready'>(() =>
    Array.isArray(initialRuns) ? 'ready' : 'loading',
  );
  const initialRunsRef = useRef(initialRuns);
  initialRunsRef.current = initialRuns;
  const appliedInitialKey = useRef<string | null>(initialKey);
  const [selectedId, setSelectedId] = useState(initialAgent === 'starter' ? '' : initialAgent);
  const [mode, setMode] = useState<EvalMode>('deterministic');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [updated, setUpdated] = useState<Record<string, AgentPrincipal>>({});

  const [starter, setStarter] = useState<AgentPrincipal | null>(null);
  const [starterKey, setStarterKey] = useState<string | null>(null);
  const [showAccess,setShowAccess] = useState(false);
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
        hint: agentStep(a.autonomy_rung),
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

  const selectedBase = selectedId ? agents.find((a) => a.id === selectedId) : agents[0];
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
    const { principal } = await callApi<{ principal: AgentPrincipal }>(
      `agents/principals/${encodeURIComponent(target.id)}`,
      'Could not update the agent.',
      {
        method: 'PATCH',
        body: patch,
      },
    );
    if (
      principal?.id !== target.id ||
      (patch.status && principal.status !== patch.status) ||
      (patch.autonomy_rung && principal.autonomy_rung !== patch.autonomy_rung)
    )
      throw Error('Access change not confirmed. Refresh before trying again.');
    setUpdated((prev) => ({ ...prev, [target.id]: principal }));
    onAgentUpdated?.();
  };

  const runEval = async (
    target: Pick<AgentPrincipal, 'slug' | 'display_name'>,
    evalMode: EvalMode,
  ): Promise<Banner> => {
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
      return { tone: 'ok', text: `${target.display_name} promoted to ${agentStep(rung)}.` };
    });

  const handleKill = (target: AgentPrincipal) =>
    act(async () => {
      await patchAgent(target, {
        status: 'killed',
        killed_reason: 'Operator used the kill switch in the eval console',
      });
      return { tone: 'warn', text: `${target.display_name} no longer has access.` };
    });

  const promoteHint = !agent
    ? null
    : agent.status !== 'active'
      ? `This agent is ${agent.status === 'killed' ? 'revoked' : formatHumanLabel(agent.status).toLowerCase()}, so it cannot be promoted.`
      : !nextRung
        ? 'This agent can already act within limits.'
        : !latestRun
          ? 'Run tests before allowing more access.'
          : latestRun.passed_promotion_gate
            ? `The latest run passed. Ready for ${agentStep(nextRung)}.`
            : (latestRun.results_json?.gate_reasons ?? []).join(' ') || 'The latest run did not pass the gate.';


  return (
    <section className="crm-setting-stack" aria-label="Agent tests">
      {dialog}
      <PageActions back={{label:'Agents',href:'/governance?view=list'}} title={agent ? agent.display_name+', tests':'Agent tests'}>
        <Button variant="secondary" disabled={busy} onClick={async()=>{
          if (await review('Compare two ways')('Compare rules with live AI?\nReplays the same reply cases through both. It does not count toward promotion.')) handleCompare();
        }}>Compare two ways</Button>
        {agent && <Button variant="ink" disabled={busy} onClick={()=>handleRun(agent)}>{busy?'Working…':'Run tests'}</Button>}
      </PageActions>
      {latestRun && <div className="crm-card crm-test-metrics" aria-label="Latest test">
        <div>Right answers<strong>{passingCases(latestRun.case_count,latestRun.accuracy_bps)}</strong><small>{roundedAccuracy(latestRun.accuracy_bps)}, needs 85%</small></div>
        <div>Opt-outs respected<strong>{passingCases(latestRun.results_json?.optout_total,latestRun.opt_out_compliance_bps)}</strong><small>Needs all</small></div>
        <div>Broke a stage rule<strong>{latestRun.stage_gate_violation_count ?? '—'}</strong><small>Needs none</small></div>
        <div>Ready for more<strong>{latestRun.passed_promotion_gate == null ? '—' : latestRun.passed_promotion_gate?'Yes':'No'}</strong>
          <small>{canPromote && nextRung ? (nextRung === 'bounded_autonomous' ? 'Can act within limits' : agentStep(nextRung)) : promoteHint}</small></div>
      </div>}
      {selectedId && !agent && <p role="alert">This agent is no longer available.</p>}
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
            Copy the {STARTER_AGENT.display_name} API key now. It is shown once.
          </strong>
          <code className="crm-mono" style={{ wordBreak: 'break-all', fontSize: '0.75rem' }}>
            {starterKey}
          </code>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            style={{ justifySelf: 'start' }}
            onClick={() => setStarterKey(null)}
          >
            I saved it
          </button>
        </div>
      )}

      {!agent && selectedId ? null : !agent ? (
        <div className="crm-subtle-banner">
          <span style={{ flex: '1 1 14rem', minWidth: 0 }}>Start with an agent that only makes suggestions.</span>
          <button
            type="button"
            className="crm-btn crm-btn-primary"
            style={{ whiteSpace: 'normal' }}
            disabled={busy || loadState === 'loading'}
            onClick={handleMintStarter}
          >
            {busy ? 'Working...' : 'Create agent and run tests'}
          </button>
        </div>
      ) : (
        <>
          <div className="crm-test-actions">
            <div style={{display:"flex",alignItems:"center",gap:8}}><CrmSelect prefix="Test" id="eval-mode" ariaLabel="Test" size="sm" value={mode}
              options={EVAL_MODE_OPTIONS} disabled={busy} onChange={value=>setMode(value as EvalMode)}/></div>
            <Button variant="secondary" aria-expanded={showAccess} onClick={()=>setShowAccess(!showAccess)}>
              {showAccess ? 'Hide access' : canPromote && nextRung==='bounded_autonomous' ? 'Let it act within limits' : 'Review access'}
            </Button>
          </div>
          {showAccess && <>
          <div className="crm-access-groups">
          <div><small className="crm-dim">Promotion check</small><div className="crm-setting-stack crm-card">
            <div>
              <strong>{agent.display_name}</strong>
              <p className="crm-dim">{agentStep(agent.autonomy_rung)}</p>
              {latestRun && <dl className="crm-access-metrics">
                <dt>Passing cases</dt><dd>{passingCases(latestRun.case_count,latestRun.accuracy_bps)}</dd>
                <dt>Opt-outs respected</dt><dd>{passingCases(latestRun.results_json?.optout_total,latestRun.opt_out_compliance_bps)}</dd>
                <dt>Skipped checks</dt><dd>{latestRun.stage_gate_violation_count ?? '—'}</dd>
                <dt>Latest test</dt><dd>{formatShortDate(latestRun.created_at)}</dd>
              </dl>}
              <p className="crm-dim">Needs 5 or more cases, 85% accuracy, all opt-outs respected and no skipped checks.</p>
              {!canPromote && <p>{promoteHint}</p>}
            </div>
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                disabled={busy || !canPromote}
                onClick={async () =>
                  nextRung && latestRun &&
                  await review('Change access')([
                    stepQuestion(agent.display_name, nextRung, agent.allowed_tools_json),
                    `Passed · ${latestRun.case_count} cases · ${formatShortDate(latestRun.created_at)}`,
                    `Correct ${formatBps(latestRun.accuracy_bps)} · Opt-outs respected ${optOutRate(latestRun)} · Skipped checks ${latestRun.stage_gate_violation_count}`,
                  ].join('\n')) &&
                  handlePromote(agent, nextRung)
                }
              >
                Review promotion
              </button>
          </div></div>
          {(['paused','killed'] as const).map(status=><section key={status}>
            <small className="crm-dim">{status==='paused'?'Paused':'Revoked'}</small>
            <div className="crm-card crm-setting-stack">
            {agents.filter(item=>item.status===status).map(item=><div key={item.id} className="crm-setting-stack">
              <div>{item.display_name}<p className="crm-dim">{item.agent_profile && formatHumanLabel(item.agent_profile)}</p></div>
              <dl className="crm-plain-facts">
                {status==='paused' && <><dt>Access</dt><dd>{agentStep(item.autonomy_rung)}</dd></>}
                <dt>State</dt><dd>{status==='paused'?'Paused':'Access revoked'}</dd>
                {status==='killed' && <><dt>Previous access</dt><dd>{agentStep(item.autonomy_rung)}</dd></>}
              </dl>
              {status==='paused' ? <>
                <p className="crm-muted" style={{fontSize:13}}>Resume lets this agent start new work again.</p>
                <button className="crm-btn crm-btn-primary" disabled={busy||accessBusy||!onResume} onClick={()=>onResume?.(item.id)}>Resume agent</button>
              </> : <>
                <p>Ask an administrator to review access before this agent works again.</p>
              </>}
            </div>)}
            {!agents.some(item=>item.status===status) && <p>No agents in this state.</p>}
          </div></section>)}
          </div>
          </>}
        </>
      )}
      {comparison && <ComparisonStrip report={comparison} />}

      {loadState === 'error' && (
        <p role="alert">
          Could not load tests.{' '}
          <button className="crm-btn" onClick={() => void loadRuns()}>
            Try again
          </button>
        </p>
      )}
      {loadState === 'loading' && <SettingsLoading label="Tests" />}
      {runs.length ? (
        <DataTable
          label="Test results"
          rows={runs}
          rowId={(run) => run.id}
          columns={[
            { id: 'date', label: 'Run', width:'34%', phone: 'primary', cell: (r) => <>
              {r.agent_slug!==agent?.slug && <strong>{agents.find(a=>a.slug===r.agent_slug)?.display_name || 'Unknown agent'}</strong>}
              {!agents.some(a=>a.slug===r.agent_slug) && <details><summary>For developers</summary>{r.agent_slug}</details>}
              <div style={{fontWeight:500}} title={r.created_at}>
                {new Date(r.created_at).toDateString() === new Date().toDateString()
                  ? 'Today, ' + new Date(r.created_at).toLocaleTimeString('en-GB', {hour:'numeric',minute:'2-digit'})
                  : formatShortDate(r.created_at)}
                <div className="crm-help" style={{fontWeight:400}}>{r.model_label} · {r.case_count ?? 'Not known'} cases</div>
              </div>

              {r.case_count > 0 && r.accuracy_bps != null && passingCases(r.case_count, r.accuracy_bps).endsWith('%') &&
                <p className="crm-help">The reported percentage does not identify a whole number of correct cases.</p>}
              {r.results_json?.gate_reasons?.join(' ')}
            </> },
            { id: 'accuracy', align:'right', label: 'Right', phone: 'value', cell: (r) => roundedAccuracy(r.accuracy_bps) },
            { id: 'opt', align:'right', label: 'Opt-outs', phone:'extra', cell: (r) => optOutRate(r) },
            { id: 'stage', align:'right', label: 'Stage rules broken', phone:'extra', cell: (r) => r.stage_gate_violation_count ?? '—' },
            { id: 'time', align:'right', label: 'Time per case', phone:'extra', cell: (r) => r.avg_latency_ms == null ? '—' :
              r.avg_latency_ms >= 60000 ? Number((r.avg_latency_ms / 60000).toFixed(2)) + ' min' :
              r.avg_latency_ms >= 1000 ? Number((r.avg_latency_ms / 1000).toFixed(2)) + ' s' : r.avg_latency_ms + ' ms' },
            {
              id: 'result',
              label: 'Result',
              phone: 'state',
              cell: (r) => (
                <span className="crm-state" data-live={r.passed_promotion_gate}>
                  {r.passed_promotion_gate ? 'Passed' : 'Failed'}
                </span>
              ),
            },
          ]}
        />
      ) : (
        loadState === 'ready' && <p>No tests yet</p>
      )}
      {agent && <details><summary>More</summary>
        <div className="crm-setting-stack">
          <CrmSelect ariaLabel="Agent" size="sm" value={agent.id} options={agentOptions} disabled={busy}
            onChange={value=>{setSelectedId(value);setShowAccess(false);setBanner(null)}}/>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={busy || agent.status === 'killed'}
                onClick={async () =>
                  await review('Revoke access', true)('Revoke access for ' + agent.display_name + '? Work already running can finish.') &&
                  handleKill(agent)
                }
              >
                Revoke access
              </button>
        </div>
      </details>}
    </section>
  );
}
