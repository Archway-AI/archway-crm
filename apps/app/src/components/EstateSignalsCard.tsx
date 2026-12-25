'use client';

import { useEffect, useRef, useState } from 'react';
import { CreditCard, Headphones, Layers, Megaphone, OctagonAlert, RefreshCw, ShoppingBag } from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';

type EstateSource = 'commerce' | 'subscriptions' | 'helpdesk' | 'campaigns';

interface EstateSignals {
  commerce_orders_count: number;
  commerce_gmv_cents: number;
  subscription_mrr_cents: number;
  subscription_risk_band: 'healthy' | 'watch' | 'at_risk';
  open_critical_tickets: number;
  campaign_touches_count: number;
  upsell_blocked: boolean;
  upsell_blocked_reason: string | null;
  currency: string;
  excluded_currencies: string[];
  signals: Array<{
    source: EstateSource;
    severity: 'info' | 'warning' | 'critical';
    headline: string;
    detail: string;
    occurred_at: string;
  }>;
}

type LoadState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: EstateSignals };

const SOURCE_ICONS = {
  commerce: ShoppingBag,
  subscriptions: CreditCard,
  helpdesk: Headphones,
  campaigns: Megaphone,
} as const;

const RISK_PILL = { healthy: 'crm-pill-ok', watch: 'crm-pill-warn', at_risk: 'crm-pill-danger' } as const;
const SEVERITY_PILL = { info: '', warning: 'crm-pill-warn', critical: 'crm-pill-danger' } as const;
const COLLAPSED_COUNT = 3;

function formatSignalCopy(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const channelMatch = /^Channel:?\s+([a-z0-9_-]+)$/i.exec(trimmed);
  if (channelMatch) {
    return `Channel: ${formatHumanLabel(channelMatch[1])}`;
  }
  const campaignMatch = /^Campaign touch:\s*([a-z0-9_-]+)$/i.exec(trimmed);
  if (campaignMatch) {
    return `Campaign touch: ${formatHumanLabel(campaignMatch[1])}`;
  }
  if (/^[a-z]+(?:_[a-z]+)+$/i.test(trimmed)) {
    return formatHumanLabel(trimmed);
  }
  return raw;
}

export type EstateSignalsPayload = EstateSignals;

export function EstateSignalsCard({
  objectSlug,
  recordId,
  initialSignals,
}: {
  objectSlug: string;
  recordId: string;
  initialSignals?: EstateSignals | null;
}) {
  const hasInitial = Boolean(initialSignals && Array.isArray(initialSignals.signals));
  const initialKey = hasInitial
    ? stableInitialJsonKey(`estate/signals:${objectSlug}:${recordId}`, initialSignals)
    : null;
  const [state, setState] = useState<LoadState>(() =>
    hasInitial ? { status: 'ready', data: initialSignals! } : { status: 'loading' },
  );
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const initialRef = useRef(initialSignals);
  initialRef.current = initialSignals;
  const appliedInitialKey = useRef<string | null>(initialKey);

  useEffect(() => {
    if (attempt === 0 && initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && initialRef.current && Array.isArray(initialRef.current.signals)) {
        appliedInitialKey.current = initialKey;
        setState({ status: 'ready', data: initialRef.current });
      }
      return;
    }
    appliedInitialKey.current = null;
    const controller = new AbortController();
    setState({ status: 'loading' });
    const query = new URLSearchParams({ object_slug: objectSlug, record_id: recordId });
    fetch(`/api/crm/estate/signals?${query}`, { signal: controller.signal })
      .then(async (res) => {
        const json = (await res.json()) as { ok?: boolean } & EstateSignals;
        if (!res.ok || !json.ok || !Array.isArray(json.signals)) throw new Error('Estate signals unavailable');
        setState({ status: 'ready', data: json });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: 'error' });
      });
    return () => controller.abort();
  }, [objectSlug, recordId, attempt, initialKey]);

  return (
    <section className="crm-card" aria-label="Account signals" aria-busy={state.status === 'loading'}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
          <Layers size={14} /> Account Signals
        </h2>
        {state.status === 'ready' && state.data.subscription_risk_band !== 'healthy' && (
          <span className={`crm-pill ${RISK_PILL[state.data.subscription_risk_band]}`}>
            Subscription {formatHumanLabel(state.data.subscription_risk_band)}
          </span>
        )}
      </div>

      {state.status === 'loading' && (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          Loading account signals...
        </p>
      )}

      {state.status === 'error' && (
        <div className="crm-subtle-banner" role="alert">
          <span>Could not load account signals. Check Helpdesk before sending an upsell quote.</span>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => setAttempt((n) => n + 1)}>
            <RefreshCw size={11} /> Retry
          </button>
        </div>
      )}

      {state.status === 'ready' && (
        <EstateSignalsBody data={state.data} expanded={expanded} onToggle={() => setExpanded((open) => !open)} />
      )}
    </section>
  );
}

function EstateSignalsBody({ data, expanded, onToggle }: { data: EstateSignals; expanded: boolean; onToggle: () => void }) {
  if (data.signals.length === 0) {
    return (
      <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
        No account signals yet. Orders, subscriptions, tickets, and campaign touches appear here once they sync.
      </p>
    );
  }

  const metrics = [
    {
      label: 'Commerce GMV',
      value: formatCurrencyCents(data.commerce_gmv_cents, data.currency),
      sub: `${data.commerce_orders_count} order${data.commerce_orders_count === 1 ? '' : 's'}`,
    },
    {
      label: 'Subscription MRR',
      value: formatCurrencyCents(data.subscription_mrr_cents, data.currency),
      sub: formatHumanLabel(data.subscription_risk_band),
    },
    {
      label: 'Urgent Tickets',
      value: String(data.open_critical_tickets),
      sub: data.open_critical_tickets > 0 ? 'Open now' : 'None open',
      danger: data.open_critical_tickets > 0,
    },
    { label: 'Campaign Touches', value: String(data.campaign_touches_count), sub: 'Attributed to deals' },
  ];
  const visible = expanded ? data.signals : data.signals.slice(0, COLLAPSED_COUNT);

  return (
    <>
      {data.upsell_blocked && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '0.625rem',
            padding: '0.75rem 0.875rem',
            border: '1px solid color-mix(in srgb, var(--ds-danger) 32%, transparent)',
            borderRadius: 'var(--ds-radius-md)',
            backgroundColor: 'var(--ds-danger-soft)',
            color: 'var(--ds-danger)',
            fontSize: '0.8125rem',
          }}
        >
          <OctagonAlert size={16} style={{ flexShrink: 0, marginTop: '0.125rem' }} />
          <div>
            <strong>Upsell blocked</strong>
            <div>{data.upsell_blocked_reason}</div>
          </div>
        </div>
      )}

      <div className="crm-estate-kpi-grid">
        {metrics.map((metric) => (
          <div key={metric.label} className="crm-estate-kpi-cell">
            <span className="crm-kpi-label">{metric.label}</span>
            <span
              className="crm-kpi-value"
              style={{ fontSize: '1.0625rem', ...(metric.danger ? { color: 'var(--ds-danger)' } : {}) }}
            >
              {metric.value}
            </span>
            <span className="crm-kpi-sub">{metric.sub}</span>
          </div>
        ))}
      </div>

      {(data.excluded_currencies?.length ?? 0) > 0 && (
        <p className="crm-dim" style={{ margin: 0 }}>
          Totals are in {data.currency} and exclude {(data.excluded_currencies ?? []).join(', ')} amounts.
        </p>
      )}

      <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: '0.625rem' }}>
        {visible.map((signal, idx) => {
          const Icon = SOURCE_ICONS[signal.source] ?? Layers;
          return (
            <li
              key={`${signal.source}-${signal.occurred_at}-${idx}`}
              style={{ display: 'grid', gap: '0.25rem', paddingTop: '0.625rem', borderTop: '1px solid var(--ds-line)' }}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <span className={`crm-pill ${SEVERITY_PILL[signal.severity] ?? ''}`}>
                  <Icon size={11} /> {formatHumanLabel(signal.source)}
                </span>
                <strong style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                  {formatSignalCopy(signal.headline)}
                </strong>
                <span className="crm-dim crm-mono" style={{ marginLeft: 'auto' }}>
                  {formatRelativeTime(signal.occurred_at)}
                </span>
              </div>
              <span className="crm-muted" style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                {formatSignalCopy(signal.detail)}
              </span>
            </li>
          );
        })}
      </ul>

      {data.signals.length > COLLAPSED_COUNT && (
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          style={{ justifySelf: 'start' }}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {expanded ? 'Show fewer' : `Show all ${data.signals.length} signals`}
        </button>
      )}
    </>
  );
}
