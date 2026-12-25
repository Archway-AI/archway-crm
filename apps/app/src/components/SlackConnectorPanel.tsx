'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { BellRing, Check, Copy, Hash, MessageSquare, RefreshCw, Send } from 'lucide-react';
import type { SlackConnectionUpsert } from '@archwayai/crm-contracts';
import { asObject, asText, crmRequest, errorMessage, type JsonObject } from '@/components/RevenueAgentDrawer';
import {
  CARD,
  ConfirmButton,
  Field,
  PanelHeading,
  PanelStatus,
  ROW,
  SPREAD_ROW,
  TabButtons,
  WRAP_PILL,
  WRAP_ROW,
  asId,
  asRows,
  useCrmAction,
} from '@/components/KnowledgeSkillsPanel';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';

const SECRET_REF_RE = /^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/;

export interface SlackConnectionDraft {
  workspace_name: string;
  team_id: string;
  bot_credential_ref: string;
  signing_secret_ref: string;
  webhook_url_ref: string;
  default_channel_id: string;
  meeting_prep_channel_id: string;
  approvals_channel_id: string;
  deal_alerts_channel_id: string;
  lead_minutes_before_meeting: number;
  enabled: boolean;
}

export interface SlackDeliveryItem {
  id: string;
  event_kind: string;
  channel_id: string;
  status: string;
  error_message: string | null;
  created_at: string;
}

export interface SlackConnectorState {
  configured: boolean;
  draft: SlackConnectionDraft;
  deliveries: SlackDeliveryItem[];
  interaction_webhook_url: string;
  updated_at: string | null;
}

export interface SlackConnectorPanelProps {
  apiBaseUrl?: string;
  orgId?: string;
  initialData?: JsonObject | null;
  deferLoad?: boolean;
}

const DEFAULT_DRAFT: SlackConnectionDraft = {
  workspace_name: 'Workspace Slack',
  team_id: '',
  bot_credential_ref: '',
  signing_secret_ref: '',
  webhook_url_ref: '',
  default_channel_id: '',
  meeting_prep_channel_id: '',
  approvals_channel_id: '',
  deal_alerts_channel_id: '',
  lead_minutes_before_meeting: 30,
  enabled: true,
};

function safeRef(value: unknown): string {
  const text = asText(value);
  return text && SECRET_REF_RE.test(text) ? text : '';
}

function clampLeadMinutes(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 30;
  return Math.max(5, Math.min(240, Math.round(num)));
}

function buildFallbackCallbackUrl(apiBaseUrl: string, orgId: string): string {
  const base = apiBaseUrl.replace(/\/+$/, '');
  return `${base}/v1/public/slack/interactions/${encodeURIComponent(orgId)}`;
}

export function parseSlackDelivery(raw: unknown): SlackDeliveryItem | null {
  const row = asObject(raw);
  const id = asId(row.id);
  const eventKind = asText(row.event_kind);
  if (!id && !eventKind) return null;
  return {
    id: id || `${eventKind}:${asText(row.created_at)}`,
    event_kind: eventKind || 'deal_alert',
    channel_id: asText(row.channel_id) || 'default',
    status: asText(row.status) || 'queued',
    error_message: asText(row.error_message) || null,
    created_at: asText(row.created_at),
  };
}

export function parseSlackConnectorState(
  json: JsonObject,
  fallbackCallbackUrl: string,
): SlackConnectorState {
  const conn = json.connection ? asObject(json.connection) : null;
  const configured = Boolean(conn && Object.keys(conn).length > 0);
  const draft: SlackConnectionDraft = configured && conn
    ? {
        workspace_name: asText(conn.workspace_name) || DEFAULT_DRAFT.workspace_name,
        team_id: asText(conn.team_id),
        bot_credential_ref: safeRef(conn.bot_credential_ref),
        signing_secret_ref: safeRef(conn.signing_secret_ref),
        webhook_url_ref: safeRef(conn.webhook_url_ref),
        default_channel_id: asText(conn.default_channel_id),
        meeting_prep_channel_id: asText(conn.meeting_prep_channel_id),
        approvals_channel_id: asText(conn.approvals_channel_id),
        deal_alerts_channel_id: asText(conn.deal_alerts_channel_id),
        lead_minutes_before_meeting: clampLeadMinutes(conn.lead_minutes_before_meeting),
        enabled: conn.enabled !== false,
      }
    : { ...DEFAULT_DRAFT };

  const deliveries = asRows(json.deliveries)
    .map(parseSlackDelivery)
    .filter((d): d is SlackDeliveryItem => d !== null);

  return {
    configured,
    draft,
    deliveries,
    interaction_webhook_url: asText(json.interaction_webhook_url) || fallbackCallbackUrl,
    updated_at: configured && conn ? asText(conn.updated_at) || null : null,
  };
}

export function validateSlackDraft(draft: SlackConnectionDraft): string | null {
  if (!draft.workspace_name.trim()) return 'Workspace name is required.';
  if (draft.workspace_name.trim().length > 120) return 'Workspace name must be 120 characters or fewer.';
  for (const [label, val] of [
    ['Bot credential reference', draft.bot_credential_ref],
    ['Signing secret reference', draft.signing_secret_ref],
    ['Webhook URL reference', draft.webhook_url_ref],
  ] as const) {
    const trimmed = val.trim();
    if (trimmed && !SECRET_REF_RE.test(trimmed)) {
      return `${label} must use a reference such as env:SLACK_BOT_TOKEN or connect:slack/bot. Never paste raw tokens.`;
    }
  }
  const mins = Number(draft.lead_minutes_before_meeting);
  if (!Number.isInteger(mins) || mins < 5 || mins > 240) {
    return 'Meeting Prep lead time must be a whole number between 5 and 240 minutes.';
  }
  return null;
}

function toSlackPayload(draft: SlackConnectionDraft): SlackConnectionUpsert {
  const opt = (v: string): string | null => {
    const t = v.trim();
    return t ? t : null;
  };
  return {
    workspace_name: draft.workspace_name.trim() || 'Workspace Slack',
    team_id: opt(draft.team_id),
    bot_credential_ref: opt(draft.bot_credential_ref),
    signing_secret_ref: opt(draft.signing_secret_ref),
    webhook_url_ref: opt(draft.webhook_url_ref),
    default_channel_id: opt(draft.default_channel_id),
    meeting_prep_channel_id: opt(draft.meeting_prep_channel_id),
    approvals_channel_id: opt(draft.approvals_channel_id),
    deal_alerts_channel_id: opt(draft.deal_alerts_channel_id),
    lead_minutes_before_meeting: clampLeadMinutes(draft.lead_minutes_before_meeting),
    enabled: draft.enabled,
  };
}

function deliveryStatusTone(status: string): string {
  const s = status.toLowerCase();
  if (s === 'sent' || s === 'delivered' || s === 'acked' || s === 'ok') return 'crm-pill-ok';
  if (s === 'failed' || s === 'error' || s === 'rejected') return 'crm-pill-danger';
  return 'crm-pill-warn';
}

export function SlackConnectorPanel({
  apiBaseUrl = 'https://api.crm.archwayai.com',
  orgId = 'org_demo',
  initialData = null,
  deferLoad = true,
}: SlackConnectorPanelProps = {}) {
  const fallbackCallbackUrl = buildFallbackCallbackUrl(apiBaseUrl, orgId);
  const initialParsed = initialData ? parseSlackConnectorState(initialData, fallbackCallbackUrl) : null;

  const [draft, setDraft] = useState<SlackConnectionDraft>(() => initialParsed?.draft ?? { ...DEFAULT_DRAFT });
  const [configured, setConfigured] = useState<boolean>(() => initialParsed?.configured ?? false);
  const [deliveries, setDeliveries] = useState<SlackDeliveryItem[]>(() => initialParsed?.deliveries ?? []);
  const initialKey = initialData
    ? stableInitialJsonKey('integrations/slack', { data: initialData, fallback: fallbackCallbackUrl })
    : null;
  const [callbackUrl, setCallbackUrl] = useState<string>(
    () => initialParsed?.interaction_webhook_url ?? fallbackCallbackUrl,
  );
  const [updatedAt, setUpdatedAt] = useState<string | null>(() => initialParsed?.updated_at ?? null);
  const [loaded, setLoaded] = useState<boolean>(() => initialParsed !== null);
  const [loading, setLoading] = useState<boolean>(() => !initialParsed && !deferLoad);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const { busy, error, notice, run } = useCrmAction();
  const latestLoad = useRef(0);
  const initialDataRef = useRef(initialData);
  initialDataRef.current = initialData;
  const appliedInitialKey = useRef<string | null>(initialKey);

  const reload = useCallback(async () => {
    const id = ++latestLoad.current;
    setLoading(true);
    try {
      const json = await crmRequest('integrations/slack');
      if (id !== latestLoad.current) return;
      const parsed = parseSlackConnectorState(json, fallbackCallbackUrl);
      setDraft(parsed.draft);
      setConfigured(parsed.configured);
      setDeliveries(parsed.deliveries);
      setCallbackUrl(parsed.interaction_webhook_url);
      setUpdatedAt(parsed.updated_at);
      setLoaded(true);
      setLoadError(null);
    } catch (err) {
      if (id === latestLoad.current) setLoadError(errorMessage(err));
    } finally {
      if (id === latestLoad.current) setLoading(false);
    }
  }, [fallbackCallbackUrl]);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && initialDataRef.current) {
        appliedInitialKey.current = initialKey;
        const parsed = parseSlackConnectorState(initialDataRef.current, fallbackCallbackUrl);
        setDraft(parsed.draft);
        setConfigured(parsed.configured);
        setDeliveries(parsed.deliveries);
        setCallbackUrl(parsed.interaction_webhook_url);
        setUpdatedAt(parsed.updated_at);
        setLoaded(true);
        setLoading(false);
        setLoadError(null);
      }
      return;
    }
    appliedInitialKey.current = null;
    if (deferLoad) return;
    void reload();
    return () => {
      latestLoad.current += 1;
    };
  }, [initialKey, deferLoad, fallbackCallbackUrl, reload]);

  const copyCallbackUrl = async () => {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const saveConnection = (e: FormEvent) => {
    e.preventDefault();
    void run('save', async () => {
      const problem = validateSlackDraft(draft);
      if (problem) throw new Error(problem);
      const payload = toSlackPayload(draft);
      const json = await crmRequest('integrations/slack', 'PUT', payload as unknown as JsonObject);
      const next = parseSlackConnectorState(
        {
          connection: json.connection,
          deliveries,
          interaction_webhook_url: json.interaction_webhook_url ?? callbackUrl,
        },
        fallbackCallbackUrl,
      );
      setDraft(next.draft);
      setConfigured(next.configured);
      setCallbackUrl(next.interaction_webhook_url);
      setUpdatedAt(next.updated_at);
      setLoaded(true);
      return `Saved Slack connector for ${next.draft.workspace_name}.`;
    });
  };

  const sendTestAlert = () =>
    void run('test', async () => {
      const channelId = draft.deal_alerts_channel_id.trim() || draft.default_channel_id.trim();
      const body: JsonObject = {
        event_kind: 'test',
        headline: 'Archway CRM Slack Connectivity Check',
        body_markdown:
          'Test alert dispatched from Governance > Native Slack Connector. Block Kit briefs and Action Ledger callbacks are online.',
        ...(channelId ? { channel_id: channelId } : {}),
      };
      const json = await crmRequest('integrations/slack/notify', 'POST', body);
      const item = parseSlackDelivery(json.delivery);
      if (item) {
        setDeliveries((prev) => [item, ...prev.filter((d) => d.id !== item.id)].slice(0, 20));
      }
      setLoaded(true);
      return item
        ? `Test alert ${item.status} to channel ${item.channel_id}.`
        : 'Test alert dispatched to Slack.';
    });

  const removeConnection = () =>
    void run('delete', async () => {
      await crmRequest('integrations/slack', 'DELETE');
      setDraft({ ...DEFAULT_DRAFT });
      setConfigured(false);
      setUpdatedAt(null);
      setLoaded(true);
      return 'Slack integration disconnected.';
    });

  return (
    <section className="crm-card" style={CARD} aria-label="Native Slack connector" aria-busy={loading}>
      <PanelHeading icon={<MessageSquare size={16} aria-hidden="true" />} title="Native Slack Connector">
        <span className={`crm-pill ${configured && draft.enabled ? 'crm-pill-ok' : configured ? 'crm-pill-warn' : ''}`}>
          <span className="crm-pill-dot" aria-hidden="true" />
          {!loaded ? 'Not loaded' : configured ? (draft.enabled ? 'Enabled' : 'Paused') : 'Not configured'}
        </span>
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          disabled={loading || busy !== null}
          onClick={() => void reload()}
        >
          <RefreshCw size={12} aria-hidden="true" /> {loading ? 'Loading...' : loaded ? 'Refresh' : 'Load Config'}
        </button>
      </PanelHeading>

      <p className="crm-muted" style={{ margin: 0 }}>
        Deliver pre-call Meeting Prep briefs, Deal Alerts, and interactive Approve/Reject Action Ledger cards directly in Slack.
      </p>

      <PanelStatus
        loading={loading}
        loadError={loadError}
        onReload={() => void reload()}
        error={error}
        notice={notice}
      />

      <div style={ROW}>
        <div style={SPREAD_ROW}>
          <span className="crm-kpi-label">Slack Interactivity Callback URL</span>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void copyCallbackUrl()}>
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy URL'}
          </button>
        </div>
        <code className="crm-mono" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
          {callbackUrl}
        </code>
        <span className="crm-dim">
          Paste this into Slack App Settings &gt; Interactivity &amp; Shortcuts &gt; Request URL. Requests are verified with your signing secret reference.
        </span>
      </div>

      <form onSubmit={saveConnection} className="crm-form-panel">
        <div style={SPREAD_ROW}>
          <div style={{ minWidth: 0 }}>
            <strong style={{ fontSize: '0.875rem' }}>Delivery Status</strong>
            <div className="crm-dim">
              {updatedAt ? `Last updated ${formatRelativeTime(updatedAt)}` : 'Configure credentials via secretRef — raw tokens are never stored.'}
            </div>
          </div>
          <TabButtons
            label="Slack connector status"
            options={[
              { id: 'enabled', label: 'Enabled' },
              { id: 'paused', label: 'Paused' },
            ]}
            value={draft.enabled ? 'enabled' : 'paused'}
            disabled={busy !== null}
            onChange={(v) => setDraft((prev) => ({ ...prev, enabled: v === 'enabled' }))}
          />
        </div>

        <div className="crm-form-grid">
          <Field label="Workspace Name" htmlFor="slack-workspace-name">
            <input
              id="slack-workspace-name"
              className="crm-input"
              required
              maxLength={120}
              placeholder="Acme Revenue Slack"
              value={draft.workspace_name}
              onChange={(e) => setDraft((prev) => ({ ...prev, workspace_name: e.target.value }))}
            />
          </Field>
          <Field label="Slack Team ID" htmlFor="slack-team-id">
            <input
              id="slack-team-id"
              className="crm-input crm-mono"
              maxLength={64}
              placeholder="T0123456789"
              value={draft.team_id}
              onChange={(e) => setDraft((prev) => ({ ...prev, team_id: e.target.value }))}
            />
          </Field>
          <Field label="Meeting Prep Lead (minutes)" htmlFor="slack-prep-lead">
            <input
              id="slack-prep-lead"
              className="crm-input crm-num"
              type="number"
              min={5}
              max={240}
              step={1}
              value={Number.isNaN(draft.lead_minutes_before_meeting) ? '' : draft.lead_minutes_before_meeting}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  lead_minutes_before_meeting: e.target.value === '' ? Number.NaN : Number(e.target.value),
                }))
              }
            />
          </Field>
        </div>

        <div className="crm-form-grid">
          <Field label="Bot Credential Ref ($secretRef)" htmlFor="slack-bot-ref">
            <input
              id="slack-bot-ref"
              className="crm-input crm-mono"
              autoComplete="off"
              placeholder="env:SLACK_BOT_TOKEN or connect:slack/bot"
              value={draft.bot_credential_ref}
              onChange={(e) => setDraft((prev) => ({ ...prev, bot_credential_ref: e.target.value }))}
            />
          </Field>
          <Field label="Signing Secret Ref ($secretRef)" htmlFor="slack-signing-ref">
            <input
              id="slack-signing-ref"
              className="crm-input crm-mono"
              autoComplete="off"
              placeholder="env:SLACK_SIGNING_SECRET"
              value={draft.signing_secret_ref}
              onChange={(e) => setDraft((prev) => ({ ...prev, signing_secret_ref: e.target.value }))}
            />
          </Field>
          <Field label="Incoming Webhook Ref ($secretRef)" htmlFor="slack-webhook-ref">
            <input
              id="slack-webhook-ref"
              className="crm-input crm-mono"
              autoComplete="off"
              placeholder="env:SLACK_WEBHOOK_URL"
              value={draft.webhook_url_ref}
              onChange={(e) => setDraft((prev) => ({ ...prev, webhook_url_ref: e.target.value }))}
            />
          </Field>
        </div>

        <div className="crm-form-grid">
          <Field label="Default Channel ID" htmlFor="slack-default-channel">
            <input
              id="slack-default-channel"
              className="crm-input crm-mono"
              maxLength={64}
              placeholder="C0123DEFAULT"
              value={draft.default_channel_id}
              onChange={(e) => setDraft((prev) => ({ ...prev, default_channel_id: e.target.value }))}
            />
          </Field>
          <Field label="Meeting Prep Channel ID" htmlFor="slack-prep-channel">
            <input
              id="slack-prep-channel"
              className="crm-input crm-mono"
              maxLength={64}
              placeholder="C0123PREP"
              value={draft.meeting_prep_channel_id}
              onChange={(e) => setDraft((prev) => ({ ...prev, meeting_prep_channel_id: e.target.value }))}
            />
          </Field>
          <Field label="Approvals Channel ID" htmlFor="slack-approvals-channel">
            <input
              id="slack-approvals-channel"
              className="crm-input crm-mono"
              maxLength={64}
              placeholder="C0123APPROVALS"
              value={draft.approvals_channel_id}
              onChange={(e) => setDraft((prev) => ({ ...prev, approvals_channel_id: e.target.value }))}
            />
          </Field>
          <Field label="Deal Alerts Channel ID" htmlFor="slack-alerts-channel">
            <input
              id="slack-alerts-channel"
              className="crm-input crm-mono"
              maxLength={64}
              placeholder="C0123DEALS"
              value={draft.deal_alerts_channel_id}
              onChange={(e) => setDraft((prev) => ({ ...prev, deal_alerts_channel_id: e.target.value }))}
            />
          </Field>
        </div>

        <div className="crm-form-footer">
          <div style={WRAP_ROW}>
            <button
              type="button"
              className="crm-btn"
              disabled={busy !== null}
              onClick={sendTestAlert}
            >
              <Send size={13} aria-hidden="true" /> {busy === 'test' ? 'Sending...' : 'Send Test Alert'}
            </button>
            {configured && (
              <ConfirmButton
                label="Disconnect"
                subject={draft.workspace_name}
                disabled={busy !== null}
                onConfirm={removeConnection}
              />
            )}
          </div>
          <button type="submit" className="crm-btn crm-btn-primary" disabled={busy !== null}>
            {busy === 'save' ? 'Saving...' : 'Save Slack Connector'}
          </button>
        </div>
      </form>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', minWidth: 0 }}>
        <div style={SPREAD_ROW}>
          <strong style={{ fontSize: '0.875rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <BellRing size={14} aria-hidden="true" /> Recent Deliveries
          </strong>
          <span className="crm-dim crm-num">{deliveries.length.toLocaleString()} logged</span>
        </div>

        {deliveries.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0 }}>
            {loaded
              ? 'No Slack deliveries logged yet. Send a test alert to verify channel routing.'
              : 'Click Load Config to inspect saved Slack settings and recent deliveries.'}
          </p>
        ) : (
          <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
            <table className="crm-table" aria-label="Recent Slack deliveries">
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Channel</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Timestamp</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((d) => (
                  <tr key={d.id}>
                    <td>
                      <span className="crm-pill" style={WRAP_PILL}>
                        {formatHumanLabel(d.event_kind)}
                      </span>
                    </td>
                    <td className="crm-mono" style={{ fontSize: '0.75rem' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                        <Hash size={11} aria-hidden="true" />
                        {d.channel_id}
                      </span>
                    </td>
                    <td>
                      <div style={{ display: 'grid', gap: '0.25rem' }}>
                        <span className={`crm-pill ${deliveryStatusTone(d.status)}`} style={{ justifySelf: 'start' }}>
                          <span className="crm-pill-dot" aria-hidden="true" />
                          {formatHumanLabel(d.status)}
                        </span>
                        {d.error_message && <span className="crm-dim">{d.error_message}</span>}
                      </div>
                    </td>
                    <td
                      className="crm-dim crm-num"
                      title={d.created_at || undefined}
                      style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                    >
                      {d.created_at ? formatRelativeTime(d.created_at) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
