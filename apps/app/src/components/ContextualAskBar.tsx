'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowUp, Lightbulb, Minus, PanelRight, Send, X, MessageSquare } from 'lucide-react';
import {
  AgentAnswer,
  asObject,
  asText,
  crmRequest,
  dispatchRevenueAgentAsk,
  errorMessage,
  parseAskSession,
  type AskSession,
  type ProposedAction,
} from '@/components/RevenueAgentDrawer';

function placeholderForPath(pathname: string): string {
  if (pathname.startsWith('/pipeline')) return 'Ask Archway about your pipeline, stalled deals, or forecast...';
  if (pathname.startsWith('/directory')) return 'Ask Archway to filter, score, or summarize these records...';
  if (pathname.startsWith('/records/deal/')) return 'Ask Archway about this deal, blockers, or draft a follow-up...';
  if (pathname.startsWith('/records/company/')) return 'Ask Archway about this account, open deals, or signals...';
  if (pathname.startsWith('/records/person/')) return 'Ask Archway about this contact or draft an outreach email...';
  if (pathname.startsWith('/today')) return 'Ask Archway about today, pending decisions, or stalled deals...';
  return 'Ask Archway anything about your CRM...';
}

function startersForPath(pathname: string): string[] {
  if (pathname.startsWith('/pipeline')) {
    return [
      'Which deals are slipping or missing a champion?',
      'Summarize weighted pipeline by stage and close risk',
      'Draft follow-ups for stalled deals in negotiation',
    ];
  }
  if (pathname.startsWith('/directory')) {
    return [
      'Which accounts have strong warmth but no open deal?',
      'Find duplicate companies or incomplete contacts',
      'Draft warm outreach for top prospects in this view',
    ];
  }
  if (pathname.startsWith('/records/')) {
    return [
      'Summarize recent context, risks, and recommended next step',
      'Draft a crisp follow-up email based on our latest activity',
      'Who else on the buying committee should we engage?',
    ];
  }
  return [
    'Which deals need my attention first today?',
    'Draft follow-ups for stalled deals after demo',
    'Onboard me: learn our ICP, sales motion, and tone',
  ];
}

export function ContextualAskBar({
  pathname,
  recordObjectSlug,
  recordId,
  onExecutedAction,
}: {
  pathname: string;
  recordObjectSlug: string | null;
  recordId: string | null;
  onExecutedAction?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [input, setInput] = useState('');
  const [open, setOpen] = useState(false);
  const [showStarters, setShowStarters] = useState(false);
  const [asking, setAsking] = useState(false);
  const [session, setSession] = useState<AskSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queue, setQueue] = useState<string[]>([]);
  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>({});
  const [doneIds, setDoneIds] = useState<Record<string, string>>({});
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const askingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const queueRef = useRef<string[]>([]);
  queueRef.current = queue;

  const starters = useMemo(() => startersForPath(pathname), [pathname]);

  useEffect(() => {
    setShowStarters(false);
  }, [pathname]);

  useEffect(() => {
    const onShortcut = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === '/') {
        e.preventDefault();
        setExpanded((prev) => {
          const next = !prev;
          if (next) window.requestAnimationFrame(() => inputRef.current?.focus());
          return next;
        });
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, []);

  const runPrompt = useCallback(
    async (question: string) => {
      const trimmed = question.trim();
      if (!trimmed) return;
      askingRef.current = true;
      setAsking(true);
      setOpen(true);
      setShowStarters(false);
      setError(null);
      setDismissedIds({});
      setDoneIds({});
      try {
        const json = await crmRequest('agent/ask', 'POST', {
          question: trimmed,
          pathname,
          ...(recordObjectSlug && recordId
            ? { record_object_slug: recordObjectSlug, record_id: recordId }
            : {}),
        });
        const parsed = parseAskSession(json);
        setSession(parsed);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        askingRef.current = false;
        setAsking(false);
        if (queueRef.current.length > 0) {
          const [next, ...rest] = queueRef.current;
          setQueue(rest);
          if (next) void runPrompt(next);
        }
      }
    },
    [pathname, recordId, recordObjectSlug],
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed) return;
    setInput('');
    if (askingRef.current) {
      setQueue((prev) => [...prev, trimmed]);
      setOpen(true);
      return;
    }
    void runPrompt(trimmed);
  };

  const pendingActions: ProposedAction[] = useMemo(() => {
    if (!session) return [];
    return session.actions.filter((a) => !a.receipt && !dismissedIds[a.id] && !doneIds[a.id]);
  }, [session, dismissedIds, doneIds]);

  const executeOne = useCallback(
    async (action: ProposedAction) => {
      if (!session || busyActionId || batchBusy) return;
      setBusyActionId(action.id);
      setError(null);
      try {
        const json = await crmRequest('agent/ask/execute', 'POST', {
          session_id: session.id,
          action_id: action.id,
          mode: 'execute',
        });
        const receipt = asObject(json.receipt);
        const summary = asText(json.summary, receipt.summary, json.message) || action.title;
        setDoneIds((prev) => ({ ...prev, [action.id]: summary }));
        onExecutedAction?.();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusyActionId(null);
      }
    },
    [batchBusy, busyActionId, onExecutedAction, session],
  );

  const executeAllPending = useCallback(async () => {
    if (!session || pendingActions.length === 0 || batchBusy) return;
    setBatchBusy(true);
    setError(null);
    try {
      for (const action of pendingActions) {
        const json = await crmRequest('agent/ask/execute', 'POST', {
          session_id: session.id,
          action_id: action.id,
          mode: 'execute',
        });
        const receipt = asObject(json.receipt);
        const summary = asText(json.summary, receipt.summary, json.message) || action.title;
        setDoneIds((prev) => ({ ...prev, [action.id]: summary }));
      }
      onExecutedAction?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBatchBusy(false);
    }
  }, [batchBusy, onExecutedAction, pendingActions, session]);

  useEffect(() => {
    if (!open || pendingActions.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        void executeAllPending();
      } else if (e.key === 'Escape') {
        setOpen(false);
        setShowStarters(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [executeAllPending, open, pendingActions.length]);

  const dockToSidebar = () => {
    const q = session?.question || input.trim() || starters[0]!;
    setOpen(false);
    setShowStarters(false);
    dispatchRevenueAgentAsk({
      question: q,
      recordObjectSlug: recordObjectSlug ?? undefined,
      recordId: recordId ?? undefined,
    });
  };

  if (!expanded) {
    return (
      <div className="crm-context-ask-shell" aria-label="Contextual Ask Archway">
        <button
          type="button"
          className="crm-context-ask-launcher"
          onClick={() => {
            setExpanded(true);
            setShowStarters(!session);
            window.requestAnimationFrame(() => inputRef.current?.focus());
          }}
        >
          <MessageSquare size={14} style={{ color: 'var(--ds-brand)' }} aria-hidden="true" />
          <span>Ask Archway</span>
          <span className="crm-kbd">⌘/</span>
        </button>
      </div>
    );
  }

  return (
    <div className="crm-context-ask-shell" aria-label="Contextual Ask Archway">
      {(open || showStarters) && (
        <section className="crm-context-ask-panel" aria-live="polite">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.8125rem', fontWeight: 600 }}>
              <MessageSquare size={14} style={{ color: 'var(--ds-brand)' }} /> Ask Archway
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
              <button
                type="button"
                className="crm-btn crm-btn-ghost crm-btn-sm"
                style={{ minHeight: '1.625rem', padding: '0 0.375rem' }}
                title="Suggested prompts"
                aria-label="Toggle suggested prompts"
                onClick={() => setShowStarters((s) => !s)}
              >
                <Lightbulb size={13} />
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-ghost crm-btn-sm"
                style={{ minHeight: '1.625rem', padding: '0 0.375rem' }}
                title="Dock to Revenue Agent sidebar"
                aria-label="Dock to Revenue Agent sidebar"
                onClick={dockToSidebar}
              >
                <PanelRight size={13} />
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-ghost crm-btn-sm"
                style={{ minHeight: '1.625rem', padding: '0 0.375rem' }}
                aria-label="Close contextual Ask panel"
                onClick={() => {
                  setOpen(false);
                  setShowStarters(false);
                }}
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {showStarters && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              {starters.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="crm-chip-toggle"
                  onClick={() => void runPrompt(s)}
                >
                  {s}
                </button>
              ))}
            </div>
          )}

          {session?.question && (
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <span
                style={{
                  padding: '0.375rem 0.75rem',
                  borderRadius: '10px',
                  backgroundColor: 'var(--ds-subtle)',
                  fontSize: '0.8125rem',
                  color: 'var(--ds-foreground)',
                }}
              >
                {session.question}
              </span>
            </div>
          )}

          {asking && (
            <div className="crm-dim" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <span className="crm-live-dot" /> Retrieving workspace records and reasoning...
            </div>
          )}

          {error && (
            <div className="crm-gate-callout" role="alert">
              {error}
            </div>
          )}

          {session && !asking && (
            <div style={{ display: 'grid', gap: '0.625rem' }}>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>
                Retrieved live CRM context
              </div>
              <AgentAnswer markdown={session.answer} />

              {session.actions.length > 0 && (
                <div className="crm-batch-card" aria-label="Proposed actions">
                  <div style={{ padding: '0.5rem 0.75rem', fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-muted)' }}>
                    Proposed actions ({pendingActions.length} ready)
                  </div>
                  {session.actions
                    .filter((a) => !dismissedIds[a.id])
                    .map((action) => {
                      const doneSummary = doneIds[action.id];
                      return (
                        <div key={action.id} className="crm-batch-row">
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {action.title}
                            </div>
                            {doneSummary ? (
                              <div className="crm-dim" style={{ color: 'var(--ds-success)' }}>
                                Done: {doneSummary}
                              </div>
                            ) : action.rationale ? (
                              <div className="crm-dim" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {action.rationale}
                              </div>
                            ) : null}
                          </div>
                          {!doneSummary && !action.receipt && (
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', flexShrink: 0 }}>
                              <button
                                type="button"
                                className="crm-btn crm-btn-ghost crm-btn-sm"
                                style={{ minHeight: '1.625rem', padding: '0 0.375rem' }}
                                aria-label={`Dismiss ${action.title}`}
                                disabled={batchBusy || busyActionId === action.id}
                                onClick={() => setDismissedIds((prev) => ({ ...prev, [action.id]: true }))}
                              >
                                <X size={12} />
                              </button>
                              <button
                                type="button"
                                className="crm-btn crm-btn-sm"
                                style={{ minHeight: '1.625rem', padding: '0 0.5rem' }}
                                aria-label={`Run ${action.title}`}
                                disabled={batchBusy || busyActionId === action.id}
                                onClick={() => void executeOne(action)}
                              >
                                <Send size={11} />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  {pendingActions.length > 0 && (
                    <div className="crm-batch-footer">
                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost crm-btn-sm"
                        disabled={batchBusy}
                        onClick={() => {
                          const next: Record<string, boolean> = { ...dismissedIds };
                          for (const a of pendingActions) next[a.id] = true;
                          setDismissedIds(next);
                        }}
                      >
                        Dismiss all
                      </button>
                      <button
                        type="button"
                        className="crm-btn crm-btn-primary crm-btn-sm"
                        disabled={batchBusy}
                        onClick={() => void executeAllPending()}
                      >
                        {batchBusy ? 'Running...' : `Approve all ${pendingActions.length}`}
                        <span className="crm-kbd" style={{ borderColor: 'rgb(255 255 255 / 0.35)', background: 'transparent', color: 'inherit' }}>
                          ⌘↵
                        </span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {queue.length > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.5rem',
                padding: '0.375rem 0.625rem',
                borderRadius: '8px',
                backgroundColor: 'var(--ds-subtle)',
                fontSize: '0.75rem',
              }}
            >
              <span className="crm-muted">
                {queue.length} queued: &ldquo;{queue[0]}&rdquo;
              </span>
              <button
                type="button"
                className="crm-btn crm-btn-ghost crm-btn-sm"
                style={{ minHeight: '1.5rem', padding: '0 0.375rem' }}
                onClick={() => setQueue([])}
              >
                Clear
              </button>
            </div>
          )}
        </section>
      )}

      <form className="crm-context-ask-bar" onSubmit={handleSubmit}>
        <MessageSquare size={15} style={{ color: 'var(--ds-brand)', flexShrink: 0 }} aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onFocus={() => {
            if (!session) setShowStarters(true);
          }}
          placeholder={placeholderForPath(pathname)}
          aria-label="Ask Archway about this view"
        />
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          style={{ minHeight: '1.75rem', padding: '0 0.4375rem' }}
          title="Suggested prompts"
          aria-label="Suggested prompts"
          onClick={() => setShowStarters((s) => !s)}
        >
          <Lightbulb size={13} />
        </button>
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          style={{ minHeight: '1.75rem', padding: '0 0.375rem' }}
          title="Minimize Ask Archway"
          aria-label="Minimize Ask Archway"
          onClick={() => {
            setOpen(false);
            setShowStarters(false);
            setExpanded(false);
          }}
        >
          <Minus size={13} />
        </button>
        <button
          type="submit"
          className="crm-btn crm-btn-primary crm-btn-sm"
          style={{ minHeight: '1.75rem', width: '1.875rem', padding: 0, borderRadius: '8px' }}
          disabled={!input.trim()}
          aria-label="Send prompt"
        >
          <ArrowUp size={14} />
        </button>
      </form>
    </div>
  );
}
