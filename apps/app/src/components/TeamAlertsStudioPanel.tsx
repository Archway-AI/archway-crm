'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  BellRing,
  Check,
  Copy,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Webhook,
} from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import { formatRelativeTime } from '@/lib/format';

interface WebhookSubRow {
  id: string;
  name: string;
  target_url: string;
  event_types_json: string[];
  status: 'active' | 'paused' | 'disabled';
  created_at?: string | null;
}

interface AlertPreset {
  id: string;
  label: string;
  tagline: string;
  defaultName: string;
  events: string[];
}

const TEAM_ALERT_PRESETS: readonly AlertPreset[] = [
  {
    id: 'hot_leads',
    label: 'Grade A Web Leads',
    tagline: 'Instant alert whenever a website lead or demo form routes into your pipeline.',
    defaultName: 'Slack #inbound-leads (Web Forms)',
    events: ['crm_lead_routed', 'crm_booking_created'],
  },
  {
    id: 'intent_spikes',
    label: 'Hot archway.js Intent',
    tagline: 'Ping your sales channel when an account hits pricing, security, or trial milestones.',
    defaultName: 'Slack #buying-intent (archway.js)',
    events: ['crm_intent_signal_detected'],
  },
  {
    id: 'deal_room',
    label: 'Deal Room POs & Q&A',
    tagline: 'Alert deal owners the second a buyer uploads a PO, asks a question, or signs.',
    defaultName: 'Slack #deal-desk (Buyer Portal)',
    events: ['crm_deal_room_document_shared', 'crm_deal_room_comment_posted', 'crm_quote_accepted'],
  },
  {
    id: 'closed_won',
    label: 'Closed Won Ring-the-Bell',
    tagline: 'Celebrate newly won deals and kick off agency or SaaS customer onboarding.',
    defaultName: 'Slack #wins (Closed Won)',
    events: ['crm_deal_won', 'crm_quote_paid'],
  },
];

const CHANNEL_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'slack', label: 'Slack Incoming Webhook (native formatting)' },
  { value: 'discord', label: 'Discord Webhook (native formatting)' },
  { value: 'custom', label: 'Zapier / Make / Custom Signed HMAC Webhook' },
];

export function TeamAlertsStudioPanel() {
  const [presetId, setPresetId] = useState<string>(TEAM_ALERT_PRESETS[0]!.id);
  const [channel, setChannel] = useState<string>('slack');
  const [name, setName] = useState<string>(TEAM_ALERT_PRESETS[0]!.defaultName);
  const [targetUrl, setTargetUrl] = useState<string>('');
  const [eventsCsv, setEventsCsv] = useState<string>(TEAM_ALERT_PRESETS[0]!.events.join(', '));
  const [subs, setSubs] = useState<WebhookSubRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState<{ name: string; secret: string } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const loadSubs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/crm/webhooks')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (res?.ok && Array.isArray(res.subscriptions)) {
        setSubs(res.subscriptions as WebhookSubRow[]);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSubs();
  }, [loadSubs]);

  const applyPreset = (preset: AlertPreset) => {
    setPresetId(preset.id);
    setName(channel === 'discord' ? preset.defaultName.replace(/^Slack/, 'Discord') : preset.defaultName);
    setEventsCsv(preset.events.join(', '));
    setNotice(null);
    setErrorMsg(null);
  };

  const handleChannelChange = (val: string) => {
    setChannel(val);
    if (val === 'discord' && name.startsWith('Slack')) {
      setName(name.replace(/^Slack/, 'Discord'));
    } else if (val === 'slack' && name.startsWith('Discord')) {
      setName(name.replace(/^Discord/, 'Slack'));
    }
  };

  const urlPlaceholder =
    channel === 'slack'
      ? 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXX'
      : channel === 'discord'
        ? 'https://discord.com/api/webhooks/1234567890/XXXXXXXX'
        : 'https://hooks.zapier.com/hooks/catch/123456/abcdef/';

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = targetUrl.trim();
    if (!cleanUrl.startsWith('https://')) {
      setErrorMsg('Webhook or Slack/Discord alert URL must start with https://');
      return;
    }
    const eventTypes = eventsCsv
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (eventTypes.length === 0) {
      setErrorMsg('Specify at least one CRM event (or * for all events).');
      return;
    }
    setSaving(true);
    setNotice(null);
    setErrorMsg(null);
    setNewSecret(null);
    try {
      const res = await fetch('/api/crm/webhooks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.trim() || 'Team Alert Webhook',
          target_url: cleanUrl,
          event_types: eventTypes,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        signing_secret?: string;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? `Could not create alert webhook (${res.status}).`);
        return;
      }
      if (json.signing_secret) {
        setNewSecret({ name: name.trim() || 'Team Alert', secret: json.signing_secret });
      }
      setTargetUrl('');
      setNotice(`Created "${name.trim()}" alert subscription. Use "Send Test" below to verify delivery.`);
      await loadSubs();
    } catch {
      setErrorMsg('Network error creating alert subscription.');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (sub: WebhookSubRow) => {
    setBusyId(sub.id);
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/webhooks/${encodeURIComponent(sub.id)}/test`, { method: 'POST' });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        delivery?: { status?: string; http_status?: number | null; last_error?: string | null };
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? `Test delivery failed (${res.status}).`);
        return;
      }
      const d = json.delivery;
      if (d?.status === 'delivered') {
        setNotice(`Delivered live test alert to "${sub.name}" (HTTP ${d.http_status ?? 200}).`);
      } else {
        setErrorMsg(`Test alert to "${sub.name}" returned ${d?.last_error ?? d?.status ?? 'error'}.`);
      }
    } catch {
      setErrorMsg('Could not reach CRM API to dispatch test alert.');
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleStatus = async (sub: WebhookSubRow) => {
    setBusyId(sub.id);
    setErrorMsg(null);
    const nextStatus = sub.status === 'active' ? 'paused' : 'active';
    try {
      const res = await fetch(`/api/crm/webhooks/${encodeURIComponent(sub.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      if (!res.ok) {
        setErrorMsg(`Could not update "${sub.name}".`);
        return;
      }
      setNotice(`${nextStatus === 'active' ? 'Resumed' : 'Paused'} "${sub.name}".`);
      await loadSubs();
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (sub: WebhookSubRow) => {
    setBusyId(sub.id);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/webhooks/${encodeURIComponent(sub.id)}`, { method: 'DELETE' });
      if (!res.ok) {
        setErrorMsg(`Could not delete "${sub.name}".`);
        return;
      }
      setNotice(`Deleted "${sub.name}".`);
      await loadSubs();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="crm-card">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
        <div style={{ display: 'grid', gap: '0.25rem', flex: '1 1 20rem', minWidth: 0 }}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.4375rem' }}>
            <BellRing size={15} /> Real-Time Team Alerts &amp; Outbound Webhooks
          </h2>
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            Stream Grade A web leads, hot archway.js intent spikes, Deal Room PO uploads, and Closed Won alerts straight into Slack, Discord, Zapier, or any HMAC-verified endpoint.
          </p>
        </div>
        <span className="crm-pill crm-pill-agent" style={{ flexShrink: 0 }}>HMAC-SHA256 · Native Slack &amp; Discord</span>
      </div>

      {notice && (
        <div className="crm-subtle-banner" role="status" style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}>
          <span>{notice}</span>
        </div>
      )}
      {errorMsg && (
        <div className="crm-gate-callout" role="alert">
          {errorMsg}
        </div>
      )}
      {newSecret && (
        <div
          style={{
            padding: '0.75rem',
            borderRadius: '8px',
            border: '1px solid var(--ds-line)',
            backgroundColor: 'var(--ds-subtle)',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
            <strong style={{ fontSize: '0.8125rem' }}>One-time HMAC signing secret for {newSecret.name}</strong>
            <code className="crm-mono" style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>
              {newSecret.secret}
            </code>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() => {
              void navigator.clipboard?.writeText(newSecret.secret);
              setCopiedSecret(true);
              window.setTimeout(() => setCopiedSecret(false), 2000);
            }}
          >
            {copiedSecret ? <Check size={12} /> : <Copy size={12} />} {copiedSecret ? 'Copied' : 'Copy Secret'}
          </button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12.5rem), 1fr))', gap: '0.5rem' }}>
        {TEAM_ALERT_PRESETS.map((preset) => {
          const active = presetId === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => applyPreset(preset)}
              style={{
                textAlign: 'left',
                padding: '0.625rem 0.75rem',
                borderRadius: '8px',
                border: active ? '1.5px solid var(--ds-brand)' : '1px solid var(--ds-line)',
                backgroundColor: active ? 'var(--ds-brand-soft)' : 'var(--ds-card)',
                cursor: 'pointer',
                display: 'grid',
                gap: '0.1875rem',
                alignContent: 'start',
                minWidth: 0,
              }}
            >
              <strong style={{ fontSize: '0.8125rem', color: active ? 'var(--ds-brand)' : 'var(--ds-foreground)' }}>
                {preset.label}
              </strong>
              <span className="crm-muted" style={{ fontSize: '0.75rem', lineHeight: 1.4 }}>
                {preset.tagline}
              </span>
            </button>
          );
        })}
      </div>

      <form onSubmit={handleCreate} className="crm-form-panel">
        <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
          <div className="crm-form-field">
            <label htmlFor="wh-channel" className="crm-form-label">Destination format</label>
            <CrmSelect
              id="wh-channel"
              ariaLabel="Webhook destination format"
              value={channel}
              options={CHANNEL_OPTIONS}
              onChange={handleChannelChange}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor="wh-name" className="crm-form-label">Alert name</label>
            <input
              id="wh-name"
              className="crm-input"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor="wh-url" className="crm-form-label">Webhook URL (https://)</label>
            <input
              id="wh-url"
              type="url"
              className="crm-input crm-mono"
              required
              placeholder={urlPlaceholder}
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor="wh-events" className="crm-form-label">Subscribed CRM events</label>
            <input
              id="wh-events"
              className="crm-input crm-mono"
              required
              value={eventsCsv}
              onChange={(e) => setEventsCsv(e.target.value)}
            />
          </div>
        </div>
        <div className="crm-form-footer">
          <span className="crm-dim">
            SSRF-protected outbound delivery with automatic retry queue and dead-letter replay.
          </span>
          <button type="submit" className="crm-btn crm-btn-primary" disabled={saving}>
            <Plus size={14} /> {saving ? 'Adding alert...' : 'Add Team Alert Webhook'}
          </button>
        </div>
      </form>

      <div style={{ display: 'grid', gap: '0.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <strong style={{ fontSize: '0.8125rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Webhook size={14} /> Configured Subscriptions ({subs.length})
          </strong>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadSubs()} disabled={loading}>
            <RefreshCw size={12} /> Refresh
          </button>
        </div>

        {subs.length === 0 ? (
          <div
            style={{
              padding: '0.875rem',
              borderRadius: '8px',
              border: '1px dashed var(--ds-line)',
              backgroundColor: 'var(--ds-subtle)',
              textAlign: 'center',
              fontSize: '0.8125rem',
            }}
            className="crm-muted"
          >
            {loading
              ? 'Loading webhook subscriptions...'
              : 'No team alerts configured yet. Pick a preset above and paste your Slack, Discord, or Zapier URL.'}
          </div>
        ) : (
          <div style={{ display: 'grid', gap: '0.4375rem' }}>
            {subs.map((sub) => {
              const isBusy = busyId === sub.id;
              const events = Array.isArray(sub.event_types_json) ? sub.event_types_json : ['*'];
              return (
                <div
                  key={sub.id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.5rem',
                    padding: '0.625rem 0.75rem',
                    borderRadius: '8px',
                    border: '1px solid var(--ds-line)',
                    backgroundColor: 'var(--ds-card)',
                    minWidth: 0,
                  }}
                >
                  <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0, flex: '1 1 14rem' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                      <strong style={{ fontSize: '0.8125rem' }}>{sub.name}</strong>
                      <span className={`crm-pill ${sub.status === 'active' ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                        {sub.status}
                      </span>
                      {sub.created_at && (
                        <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                          {formatRelativeTime(sub.created_at)}
                        </span>
                      )}
                    </div>
                    <span className="crm-dim crm-mono" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere' }}>
                      {sub.target_url}
                    </span>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem', marginTop: '0.125rem' }}>
                      {events.slice(0, 5).map((ev) => (
                        <span key={ev} className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                          {ev}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', flexShrink: 0 }}>
                    <button type="button" className="crm-btn crm-btn-sm" disabled={isBusy} onClick={() => void handleTest(sub)}>
                      <Send size={12} /> Send Test
                    </button>
                    <button type="button" className="crm-btn crm-btn-sm" disabled={isBusy} onClick={() => void handleToggleStatus(sub)}>
                      {sub.status === 'active' ? <Pause size={12} /> : <Play size={12} />}
                      {sub.status === 'active' ? 'Pause' : 'Resume'}
                    </button>
                    <button
                      type="button"
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      style={{ color: 'var(--ds-danger)' }}
                      disabled={isBusy}
                      onClick={() => void handleDelete(sub)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
