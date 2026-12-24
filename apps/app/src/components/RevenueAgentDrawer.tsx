'use client';

import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { Check, History, ListPlus, Play, Send, Sparkles } from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

export interface AgentCitation {
  label: string;
  href: string;
}

export interface AgentAiMeta {
  usedLlm?: boolean;
  provider?: string | null;
  latencyMs?: number | null;
}

interface ProposedAction {
  id: string;
  title: string;
  rationale: string;
  risk: string;
  /** Set when the action already ran or was queued, so an answer opened from history cannot run it again. */
  receipt: string | null;
}

interface AskSession {
  id: string;
  question: string;
  answer: string;
  citations: AgentCitation[];
  actions: ProposedAction[];
  aiMeta: AgentAiMeta;
  createdAt: string | null;
}

type ExecuteMode = 'execute' | 'queue_autopilot';
type ActionState = { phase: 'busy'; mode: ExecuteMode } | { phase: 'done'; receipt: string } | { phase: 'failed'; message: string };

export interface RevenueAgentAskDetail {
  question: string;
  routeContext?: string;
  recordObjectSlug?: string;
  recordId?: string;
  recordTitle?: string;
}

export interface RevenueAgentDrawerProps {
  pathname: string;
  recordObjectSlug?: string | null;
  recordId?: string | null;
  recordTitle?: string | null;
  pendingQuestion?: string | null;
  onConsumedPendingQuestion?: () => void;
  onExecutedAction?: () => void;
}

export const REVENUE_AGENT_ASK_EVENT = 'archway-crm:ask-agent';
const DEFAULT_HREF = '/today';
const HISTORY_LIMIT = 8;

const ROUTE_LABELS: Record<string, string> = {
  today: 'Today',
  pipeline: 'Pipeline',
  inbox: 'Inbox',
  directory: 'Directory',
  records: 'Record',
  catalog: 'Catalog',
  governance: 'Governance',
  reports: 'Reports',
};

/** Citations come from model output, so only same-origin page paths may become links. */
export function sanitizeCitationHref(href: string): string {
  const path = String(href ?? '').trim();
  // Browsers read "/\host" as "//host" and drop tabs and newlines, so either could leave this origin.
  if (!path.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(path)) return DEFAULT_HREF;
  try {
    const base = 'https://crm.invalid';
    const url = new URL(path, base);
    // API paths can have side effects, and `Link` prefetches what it points to.
    if (url.origin !== base || url.pathname.startsWith('//') || /^\/api(\/|$)/i.test(url.pathname)) return DEFAULT_HREF;
    return path;
  } catch {
    return DEFAULT_HREF;
  }
}

function routeSection(pathname: string): string {
  return pathname.split(/[/?#]/)[1] || 'today';
}

export function buildContextualStarters(pathname: string, recordTitle?: string | null): string[] {
  switch (routeSection(pathname)) {
    case 'pipeline':
      return [
        'Which deals are most likely to slip this month?',
        'Which open deals have no next step?',
        'Where is pipeline value concentrated by stage?',
      ];
    case 'inbox':
      return [
        'Which buyer replies need an answer first?',
        'Summarize the objections buyers raised this week.',
        'Which threads have gone quiet after our last email?',
      ];
    case 'directory':
      return [
        'Which accounts have had no contact in 30 days?',
        'Which companies have no open deal?',
        'Which contacts are missing a job title or email?',
      ];
    case 'records': {
      const subject = recordTitle?.trim() || 'this record';
      return [
        `Summarize the latest activity on ${subject}.`,
        `What is the biggest risk for ${subject}?`,
        `What should I do next on ${subject}?`,
      ];
    }
    default:
      return [
        'What should I focus on today?',
        'Which deals are at risk and why?',
        'Which approvals or replies are waiting on me?',
      ];
  }
}

export function askActionRiskTone(risk: string): string {
  return risk === 'high' ? 'crm-pill-warn' : 'crm-pill-ok';
}

export function agentScopeLabel(pathname: string, recordObjectSlug?: string | null, recordTitle?: string | null): string {
  if (recordObjectSlug) return `Scoped to ${formatHumanLabel(recordObjectSlug)}${recordTitle ? ` · ${recordTitle}` : ''}`;
  const section = routeSection(pathname);
  return `Workspace-wide · ${ROUTE_LABELS[section] ?? formatHumanLabel(section)}`;
}

/** Opens the Revenue Agent with a question from anywhere in the app. The app frame listens for this event. */
export function dispatchRevenueAgentAsk(detail: RevenueAgentAskDetail): void {
  window.dispatchEvent(new CustomEvent(REVENUE_AGENT_ASK_EVENT, { detail }));
}

export type JsonObject = Record<string, unknown>;

export function asObject(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function asText(...values: unknown[]): string {
  return values.find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? '';
}

/** Calls the CRM API and throws an `Error` with a readable message unless the response is `{ ok: true }`. */
export async function crmRequest(path: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' = 'GET', body?: JsonObject): Promise<JsonObject> {
  const res = await fetch(`/api/crm/${path}`, {
    method,
    ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  }).catch(() => null);
  if (!res) throw new Error('Could not reach the server. Check your connection and try again.');
  const json = asObject(await res.json().catch(() => null));
  if (!res.ok || json.ok !== true) {
    throw new Error(asText(asObject(json.error).message) || `The request failed (${res.status}).`);
  }
  return json;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong. Try again.';
}

export function parseCitations(value: unknown): AgentCitation[] {
  if (!Array.isArray(value)) return [];
  return value.map(asObject).flatMap((c) => {
    const href = asText(c.href);
    return href ? [{ href, label: asText(c.label, c.title) || href }] : [];
  });
}

export function parseAiMeta(value: unknown): AgentAiMeta {
  const meta = asObject(value);
  const latency = meta.latencyMs ?? meta.latency_ms;
  return {
    usedLlm: (meta.usedLlm ?? meta.used_llm) === true,
    provider: asText(meta.provider) || null,
    latencyMs: typeof latency === 'number' ? latency : null,
  };
}

export function aiEngineLabel(meta: AgentAiMeta): string {
  return (meta.usedLlm && meta.provider) || 'Grounded Engine';
}

export function parseAskSession(value: unknown, fallbackQuestion = ''): AskSession {
  const row = asObject(value);
  const actions = row.proposed_actions ?? row.proposed_actions_json;
  const executedRows = row.executed_actions ?? row.executed_actions_json;
  const executed = (Array.isArray(executedRows) ? executedRows : []).map(asObject);
  // History rows carry the stored columns, where `deterministic` means no model was used.
  const storedProvider = asText(row.ai_provider);
  const storedMeta = { usedLlm: storedProvider !== '' && storedProvider !== 'deterministic', provider: storedProvider, latencyMs: row.latency_ms };
  return {
    id: asText(row.session_id, row.id),
    question: asText(row.question) || fallbackQuestion,
    answer: asText(row.answer_markdown),
    citations: parseCitations(row.citations ?? row.citations_json),
    actions: (Array.isArray(actions) ? actions : []).map(asObject).flatMap((a) => {
      const id = asText(a.action_id, a.id);
      if (!id) return [];
      const title = asText(a.title) || 'Proposed action';
      const run = executed.find((e) => asText(e.action_id, e.id) === id && !/fail|error/.test(asText(e.status)));
      const mode = run?.mode === 'queue_autopilot' ? 'queue_autopilot' : 'execute';
      return [{
        id,
        title,
        rationale: asText(a.rationale),
        risk: asText(a.risk, a.risk_level) || 'standard',
        receipt: run ? receiptText(asText(run.status), mode, asText(run.summary) || title) : null,
      }];
    }),
    aiMeta: parseAiMeta(row.ai_meta ?? storedMeta),
    createdAt: asText(row.created_at) || null,
  };
}

function receiptText(status: string, mode: ExecuteMode, summary: string): string {
  const queued = mode === 'queue_autopilot' || /queued|pending/.test(status);
  return `${queued ? 'Queued in Autopilot' : 'Executed'} · ${summary}`;
}

const INLINE_RE = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const [raw, bold, code, linkText, href] = match;
    nodes.push(text.slice(last, match.index));
    if (bold) nodes.push(<strong key={match.index}>{bold}</strong>);
    else if (code) nodes.push(<code key={match.index} className="crm-mono">{code}</code>);
    // A link that fails the check keeps its text and loses its target.
    else if (sanitizeCitationHref(href!) === href) nodes.push(<Link key={match.index} href={href} style={{ textDecoration: 'underline' }}>{linkText}</Link>);
    else nodes.push(linkText);
    last = match.index + raw.length;
  }
  nodes.push(text.slice(last));
  return nodes;
}

type AnswerBlock = { kind: 'p' | 'h' | 'ul' | 'ol'; lines: string[] };

function parseAnswerBlocks(markdown: string): AnswerBlock[] {
  const blocks: AnswerBlock[] = [];
  let startNew = true;
  for (const line of markdown.split(/\r?\n/).map((l) => l.trim())) {
    if (!line) {
      startNew = true;
      continue;
    }
    const [, heading] = /^#{1,6}\s+(.*)$/.exec(line) ?? [];
    const [, bullet] = /^[-*•]\s+(.*)$/.exec(line) ?? [];
    const [, ordered] = /^\d+[.)]\s+(.*)$/.exec(line) ?? [];
    const kind = heading ? 'h' : bullet ? 'ul' : ordered ? 'ol' : 'p';
    const text = heading ?? bullet ?? ordered ?? line;
    const previous = blocks.at(-1);
    if (!startNew && previous?.kind === kind && kind !== 'h') previous.lines.push(text);
    else blocks.push({ kind, lines: [text] });
    startNew = false;
  }
  return blocks;
}

/** Renders the small Markdown subset the agent writes as React elements, so no HTML in an answer is ever parsed. */
export function AgentAnswer({ markdown }: { markdown: string }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', fontSize: '0.875rem', lineHeight: 1.55, overflowWrap: 'anywhere' }}>
      {parseAnswerBlocks(markdown).map(({ kind, lines }, i) => {
        if (kind === 'h') return <strong key={i}>{renderInline(lines[0]!)}</strong>;
        if (kind === 'p') {
          return (
            <p key={i} style={{ margin: 0 }}>
              {lines.map((line, j) => (
                <Fragment key={j}>
                  {j > 0 && ' '}
                  {renderInline(line)}
                </Fragment>
              ))}
            </p>
          );
        }
        const List = kind;
        return (
          <List key={i} style={{ margin: 0, paddingLeft: '1.25rem', listStyle: kind === 'ul' ? 'disc' : 'decimal', display: 'grid', gap: '0.25rem' }}>
            {lines.map((line, j) => <li key={j}>{renderInline(line)}</li>)}
          </List>
        );
      })}
    </div>
  );
}

const WRAP_ROW: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 };
const WRAP_TEXT: CSSProperties = { maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere', textAlign: 'left' };
const ONE_COLUMN: CSSProperties = { gridTemplateColumns: 'minmax(0, 1fr)' };

export function CitationChips({ citations }: { citations: AgentCitation[] }) {
  if (citations.length === 0) return null;
  return (
    <div style={WRAP_ROW} role="group" aria-label="Sources">
      {citations.map((c, i) => (
        <Link key={`${c.href}:${i}`} href={sanitizeCitationHref(c.href)} className="crm-chip" style={{ ...WRAP_TEXT, textDecoration: 'none' }}>
          {c.label}
        </Link>
      ))}
    </div>
  );
}

export function RevenueAgentDrawer({
  pathname,
  recordObjectSlug,
  recordId,
  recordTitle,
  pendingQuestion,
  onConsumedPendingQuestion,
  onExecutedAction,
}: RevenueAgentDrawerProps) {
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<AskSession | null>(null);
  const [actionStates, setActionStates] = useState<Record<string, ActionState>>({});
  const [history, setHistory] = useState<AskSession[] | null>(null);
  const [historyFailed, setHistoryFailed] = useState(false);
  const latestAsk = useRef(0);
  const consumedQuestion = useRef<string | null>(null);
  const runningActions = useRef(new Set<string>());

  const loadHistory = useCallback(async () => {
    try {
      const json = await crmRequest(`agent/ask/history?limit=${HISTORY_LIMIT}`);
      const rows = json.history ?? json.sessions ?? json.items;
      setHistory((Array.isArray(rows) ? rows : []).map((row) => parseAskSession(row)));
      setHistoryFailed(false);
    } catch {
      setHistoryFailed(true);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const ask = async (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    const askId = ++latestAsk.current;
    setAsking(text);
    setError(null);
    setSession(null);
    try {
      const json = await crmRequest('agent/ask', 'POST', {
        question: text,
        route_context: pathname,
        record_object_slug: recordObjectSlug ?? undefined,
        record_id: recordId ?? undefined,
      });
      if (askId !== latestAsk.current) return;
      setSession(parseAskSession({ ...json, ...asObject(json.session) }, text));
      setQuestion('');
      void loadHistory();
    } catch (err) {
      if (askId !== latestAsk.current) return;
      setQuestion(text);
      setError(errorMessage(err));
    } finally {
      if (askId === latestAsk.current) setAsking(null);
    }
  };

  // Runs once per question handed over by the frame, even if the parent re-renders before it clears the prop.
  useEffect(() => {
    if (!pendingQuestion) {
      consumedQuestion.current = null;
    } else if (consumedQuestion.current !== pendingQuestion) {
      consumedQuestion.current = pendingQuestion;
      void ask(pendingQuestion);
      onConsumedPendingQuestion?.();
    }
  });

  const runAction = async (sessionId: string, action: ProposedAction, mode: ExecuteMode) => {
    const key = `${sessionId}:${action.id}`;
    if (runningActions.current.has(key)) return;
    runningActions.current.add(key);
    const setState = (state: ActionState) => setActionStates((prev) => ({ ...prev, [key]: state }));
    setState({ phase: 'busy', mode });
    try {
      const json = await crmRequest('agent/ask/execute', 'POST', { session_id: sessionId, action_id: action.id, mode });
      const receipt = asObject(json.receipt);
      const summary = asText(json.summary, receipt.summary, json.message) || action.title;
      setState({ phase: 'done', receipt: receiptText(asText(json.status, receipt.status), mode, summary) });
      onExecutedAction?.();
    } catch (err) {
      setState({ phase: 'failed', message: errorMessage(err) });
    } finally {
      runningActions.current.delete(key);
    }
  };

  const openPastSession = (past: AskSession) => {
    latestAsk.current += 1;
    setAsking(null);
    setError(null);
    setSession(past);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void ask(question);
  };

  const busy = asking !== null;

  return (
    <section className="crm-section" aria-label="Revenue Agent">
      <div style={WRAP_ROW}>
        <span className="crm-pill crm-pill-agent" style={WRAP_TEXT}>
          <Sparkles size={12} aria-hidden="true" style={{ flexShrink: 0 }} /> {agentScopeLabel(pathname, recordObjectSlug, recordTitle)}
        </span>
      </div>

      <div style={WRAP_ROW} role="group" aria-label="Suggested questions">
        {buildContextualStarters(pathname, recordTitle).map((starter) => (
          <button key={starter} type="button" className="crm-btn crm-btn-sm" style={WRAP_TEXT} disabled={busy} onClick={() => void ask(starter)}>
            {starter}
          </button>
        ))}
      </div>

      <form onSubmit={handleSubmit} style={{ display: 'flex', gap: '0.5rem', minWidth: 0 }}>
        <input
          aria-label="Ask the Revenue Agent"
          className="crm-input"
          style={{ flex: 1, minWidth: 0 }}
          placeholder="Ask about deals, contacts, or replies..."
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <button type="submit" className="crm-btn crm-btn-primary" disabled={busy || !question.trim()}>
          <Send size={13} aria-hidden="true" /> {busy ? 'Asking...' : 'Ask'}
        </button>
      </form>

      {error && <div className="crm-gate-callout" role="alert" style={{ overflowWrap: 'anywhere' }}>{error}</div>}

      <div aria-live="polite" aria-busy={busy} style={{ display: 'grid', ...ONE_COLUMN, gap: '0.75rem' }}>
        {asking && (
          <div className="crm-card" style={ONE_COLUMN}>
            <strong style={{ fontSize: '0.875rem', overflowWrap: 'anywhere' }}>{asking}</strong>
            <span className="crm-muted">Reading your CRM records...</span>
          </div>
        )}

        {session && (
          <article className="crm-card" style={ONE_COLUMN}>
            <strong style={{ fontSize: '0.875rem', overflowWrap: 'anywhere' }}>{session.question}</strong>
            {session.answer ? <AgentAnswer markdown={session.answer} /> : <p className="crm-muted" style={{ margin: 0 }}>The agent returned no answer.</p>}
            <CitationChips citations={session.citations} />
            <div style={WRAP_ROW}>
              <span className="crm-pill crm-pill-agent" style={WRAP_TEXT}>{aiEngineLabel(session.aiMeta)}</span>
              {session.aiMeta.latencyMs != null && <span className="crm-pill crm-num">{Math.round(session.aiMeta.latencyMs)} ms</span>}
            </div>
          </article>
        )}

        {session && session.actions.length > 0 && (
          <section className="crm-section" aria-label="Proposed Actions">
            <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Proposed Actions</h3>
            {session.actions.map((action) => (
              <ProposedActionCard
                key={action.id}
                action={action}
                state={actionStates[`${session.id}:${action.id}`] ?? (action.receipt ? { phase: 'done', receipt: action.receipt } : undefined)}
                onRun={(mode) => void runAction(session.id, action, mode)}
              />
            ))}
          </section>
        )}
      </div>

      <details>
        <summary style={{ cursor: 'pointer', fontSize: '0.8125rem', fontWeight: 600 }}>
          <History size={13} aria-hidden="true" style={{ display: 'inline', verticalAlign: '-2px' }} /> Recent Questions
        </summary>
        <div style={{ display: 'grid', ...ONE_COLUMN, gap: '0.375rem', marginTop: '0.5rem' }}>
          {historyFailed ? (
            <div style={WRAP_ROW}>
              <span className="crm-muted">Could not load recent questions.</span>
              <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadHistory()}>Retry</button>
            </div>
          ) : !history ? (
            <span className="crm-muted">Loading recent questions...</span>
          ) : history.length === 0 ? (
            <span className="crm-muted">Questions you ask appear here.</span>
          ) : (
            history.map((past, i) => (
              <button
                key={past.id || i}
                type="button"
                className="crm-btn crm-btn-sm"
                style={{ justifyContent: 'space-between', gap: '0.75rem', minWidth: 0 }}
                onClick={() => openPastSession(past)}
              >
                <span style={{ minWidth: 0, textAlign: 'left', overflowWrap: 'anywhere' }}>{past.question}</span>
                <span className="crm-dim" style={{ flexShrink: 0 }}>{formatRelativeTime(past.createdAt)}</span>
              </button>
            ))
          )}
        </div>
      </details>
    </section>
  );
}

function ProposedActionCard({ action, state, onRun }: { action: ProposedAction; state?: ActionState; onRun: (mode: ExecuteMode) => void }) {
  const busyMode = state?.phase === 'busy' ? state.mode : null;
  return (
    <div className="crm-card" style={{ ...ONE_COLUMN, gap: '0.5rem' }}>
      <div style={{ ...WRAP_ROW, justifyContent: 'space-between' }}>
        <strong style={{ minWidth: 0, fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>{action.title}</strong>
        <span className={`crm-pill ${askActionRiskTone(action.risk)}`}>{action.risk === 'high' ? 'High risk' : 'Standard'}</span>
      </div>
      {action.rationale && <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>{action.rationale}</p>}
      {state?.phase === 'failed' && <div className="crm-gate-callout" role="alert" style={{ overflowWrap: 'anywhere' }}>{state.message}</div>}
      {state?.phase === 'done' ? (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{ justifyContent: 'flex-start', gap: '0.375rem', backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
        >
          <Check size={13} aria-hidden="true" />
          <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{state.receipt}</span>
        </div>
      ) : (
        <div style={WRAP_ROW}>
          <button type="button" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busyMode !== null} onClick={() => onRun('execute')}>
            <Play size={12} aria-hidden="true" /> {busyMode === 'execute' ? 'Running...' : 'Approve & Run'}
          </button>
          <button type="button" className="crm-btn crm-btn-sm" disabled={busyMode !== null} onClick={() => onRun('queue_autopilot')}>
            <ListPlus size={12} aria-hidden="true" /> {busyMode === 'queue_autopilot' ? 'Queuing...' : 'Queue in Autopilot'}
          </button>
        </div>
      )}
    </div>
  );
}
