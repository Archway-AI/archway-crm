'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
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
      { label: 'Cadences Sent', value: Number(heartbeat?.cadences_advanced ?? 0) },
      { label: 'Mailboxes Polled', value: Number(heartbeat?.mailboxes_polled ?? 0) },
      { label: 'Webhooks Delivered', value: Number(heartbeat?.webhooks_delivered ?? 0) },
      { label: 'Rotting Escalated', value: Number(heartbeat?.rotting_escalated ?? 0) },
    ],
  };
}

export function WorkerHealthCard({
  initialStatus,
  deferLoad = false,
}: {
  initialStatus?: { ok?: boolean; heartbeat?: WorkerHeartbeat | null } | null;
  deferLoad?: boolean;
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

  const summary = heartbeat === undefined ? null : formatWorkerHealthSummary(heartbeat);

  return (
    <section
      className="crm-card"
      style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}
      aria-label="Durable worker health"
      aria-busy={loading}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          <Activity size={16} aria-hidden="true" /> Durable Worker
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
            <RefreshCw size={12} aria-hidden="true" /> {loading ? 'Loading...' : 'Refresh'}
          </button>
        </div>
      </div>

      {failed && (
        <div className="crm-subtle-banner" role="alert">
          <span>Could not load worker status. Refresh to try again.</span>
        </div>
      )}
      {!summary && !failed && (
        <p className="crm-muted" style={{ margin: 0 }}>
          Loading worker status...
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
                  {metric.value.toLocaleString('en-US')}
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
    </section>
  );
}
