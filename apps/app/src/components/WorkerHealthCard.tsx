'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, RefreshCw, TriangleAlert } from 'lucide-react';
import { formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';

export interface WorkerHeartbeat {
  status: string;
  worker_version: string | null;
  shadow_mode: boolean;
  last_tick_at: string | null;
  webhooks_delivered: number;
  rotting_escalated: number;
  mailboxes_polled: number;
  cadences_advanced: number;
  last_error: string | null;
}

/** The worker ticks every 2 minutes by default. A stopped worker leaves its last status behind. */
const STALE_AFTER_MS = 15 * 60_000;

export function formatWorkerHealthSummary(heartbeat: WorkerHeartbeat | null, now: number = Date.now()) {
  const stale = Boolean(heartbeat?.last_tick_at) && now - Date.parse(heartbeat!.last_tick_at!) > STALE_AFTER_MS;
  const healthy = (heartbeat?.status === 'healthy' || heartbeat?.status === 'ok') && !stale;
  return {
    label: !heartbeat ? 'Not yet reported' : healthy ? 'Healthy' : 'Degraded',
    tone: !heartbeat ? '' : healthy ? 'crm-pill-ok' : 'crm-pill-warn',
    stale,
    shadowMode: heartbeat?.shadow_mode === true,
    metrics: [
      { label: 'Cadences Sent', value: heartbeat?.cadences_advanced ?? null },
      { label: 'Mailboxes Polled', value: heartbeat?.mailboxes_polled ?? null },
      { label: 'Webhooks Delivered', value: heartbeat?.webhooks_delivered ?? null },
      { label: 'Stalled deals escalated', value: heartbeat?.rotting_escalated ?? null },
    ],
  };
}

export function WorkerHealthCard({
  initialStatus,
  deferLoad = false,
  children,
}: {
  initialStatus?: { ok?: boolean; heartbeat?: WorkerHeartbeat | null } | null;
  deferLoad?: boolean;
  children?: React.ReactNode;
} = {}) {
  const initialKey = initialStatus?.ok ? stableInitialJsonKey('workers/status', initialStatus) : null;
  /** `undefined` until the first successful load. `null` means no worker has reported. */
  const [heartbeat, setHeartbeat] = useState<WorkerHeartbeat | null | undefined>(() =>
    initialStatus?.ok ? (initialStatus.heartbeat ?? null) : undefined,
  );
  const [loading, setLoading] = useState(!initialStatus?.ok);
  const [failed, setFailed] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const initialStatusRef = useRef(initialStatus);
  initialStatusRef.current = initialStatus;
  const appliedInitialKey = useRef<string | null>(initialKey);

  const load = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    try {
      const res = await fetch('/api/crm/workers/status', { signal: controller.signal });
      const json = (await res.json()) as { ok?: boolean; heartbeat?: WorkerHeartbeat | null };
      if (!res.ok || !json.ok) throw new Error('Worker status unavailable');
      if (controller.signal.aborted) return;
      setHeartbeat(json.heartbeat ?? null);
      setFailed(false);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && initialStatusRef.current?.ok) {
        appliedInitialKey.current = initialKey;
        setHeartbeat(initialStatusRef.current.heartbeat ?? null);
        setFailed(false);
        setLoading(false);
      }
      return;
    }
    appliedInitialKey.current = null;
    if (deferLoad) return;
    void load();
    return () => requestRef.current?.abort();
  }, [load, initialKey, deferLoad]);

  const summary = failed || heartbeat === undefined ? null : formatWorkerHealthSummary(heartbeat);

  const needsAttention = !failed && (!summary || summary.label !== 'Healthy' || !!heartbeat?.last_error || summary.shadowMode);
  return <>
    {failed && (
    <div className="crm-subtle-banner crm-read-notice" role="alert">
      <TriangleAlert size={15} color="var(--ds-danger)" aria-hidden="true" />
      <span><strong style={{fontSize:14}}>Worker status is unavailable.</strong> You can still review record holds and agent notes.</span>
      <button type="button" className="crm-btn crm-btn-sm" disabled={loading} onClick={() => void load()}>
        {loading ? 'Checking…' : 'Try again'}
      </button>
    </div>
    )}
    <details key={failed ? "failed" : "worker"} className="crm-worker-details" open={needsAttention}>
      <summary>{needsAttention
        ? 'Background service · ' + (summary?.label ?? 'Checking') : 'For developers'}</summary>
      {!failed && (
    <section
      className="crm-card"
      style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}
      aria-label="Durable worker health"
      aria-busy={loading}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          <Activity size={16} aria-hidden="true" /> Background service
        </h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          {summary?.shadowMode && <span className="crm-pill crm-pill-agent">Shadow Mode</span>}
          {summary && (
            <span className={`crm-pill ${summary.tone}`}>
              <span className="crm-pill-dot" aria-hidden="true" />
              {summary.label}
            </span>
          )}
          <button type="button" className="crm-btn crm-btn-sm" disabled={loading} onClick={() => void load()}>
            <RefreshCw size={12} aria-hidden="true" /> {loading ? 'Checking…' : 'Refresh'}
          </button>
        </div>
      </div>

      {!summary && (
        <p className="crm-muted" style={{ margin: 0 }}>
          <span role="status" aria-label="Loading worker status">Service status · ···</span>
        </p>
      )}
      {heartbeat === null && (
        <p className="crm-muted" style={{ margin: 0 }}>
          No worker has reported yet. Cadences, mailbox sync, and webhooks run once the worker starts.
        </p>
      )}

      {heartbeat && summary && (
        <>
          <p className="crm-dim" style={{ margin: 0, overflowWrap: 'anywhere' }}>
            Last tick {formatRelativeTime(heartbeat.last_tick_at)}
            {heartbeat.worker_version && `, version ${heartbeat.worker_version}`}
            {summary.stale && '. The worker may have stopped.'}
          </p>
          <div
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr))', gap: '0.75rem' }}
          >
            {summary.metrics.map((metric) => (
              <div key={metric.label} style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                <span className="crm-kpi-label">{metric.label}</span>
                <span className="crm-kpi-value" style={{ fontSize: '1.125rem', overflowWrap: 'anywhere' }}>
                  {metric.value?.toLocaleString('en-US') ?? 'Unavailable'}
                </span>
              </div>
            ))}
          </div>
          {heartbeat.last_error && (
            <p className="crm-muted" style={{ margin: 0, overflowWrap: 'anywhere' }}>
              Last error: {heartbeat.last_error}
            </p>
          )}
        </>
      )}
    </section>)}
      {children}
    </details>
  </>;
}
