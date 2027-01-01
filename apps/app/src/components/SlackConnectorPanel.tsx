'use client';

import { channelDestination, channelLabel, isChannelId } from './slack-channel';

import { Notice } from './Notice';
import { useSettingsReview } from './SettingsReview';
import { Button, SidePanel, Card, CardHeader, CardTitle, Checkbox } from '@archwayai/ui/ui';
import {PageActions} from '@archwayai/ui/frame';
import {useDraftNavigation} from '@/lib/draft-navigation';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy } from 'lucide-react';
import type { SlackConnectionUpsert } from '@archwayai/crm-contracts';
import { asObject, asText, crmRequest, errorMessage, type JsonObject } from '@/components/RevenueAgentDrawer';
import {
  ConfirmButton,
  Field,
  PanelStatus,
  ROW,
  SPREAD_ROW,
  WRAP_ROW,
  asId,
  asRows,
  useCrmAction,
} from '@/components/KnowledgeSkillsPanel';
import { formatHumanLabel, formatRelativeTime, formatShortDate } from '@/lib/format';
import { deliveryStatusLabel } from './delivery-status';
import { stableInitialJsonKey } from '@/lib/hydration-key';

const SECRET_REF_RE = /^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/;

const channels = [
  ['meeting_prep_channel_id', 'Channel for meeting notes', 'prep', '#sales-meetings'],
  ['approvals_channel_id', 'Channel for approvals', 'approvals', '#approvals'],
  ['deal_alerts_channel_id', 'Channel for deals', 'alerts', '#sales'],
  ['default_channel_id', 'Channel for everything else', 'default', '#sales'],
] as const;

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
  proposal?: {title: string; recipient: string; sending: boolean; submit: () => Promise<void>; close: () => void};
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
    channel_id: asText(row.channel_id),
    status: asText(row.status) || 'unconfirmed',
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
      return `${label} must use a reference such as env:CRM_SLACK_BOT_TOKEN or connect:slack/bot. Never paste raw tokens.`;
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
  proposal,
  apiBaseUrl = 'http://127.0.0.1:4201',
  orgId = 'org_demo',
  initialData = null,
  deferLoad = true,
}: SlackConnectorPanelProps = {}) {
  const fallbackCallbackUrl = buildFallbackCallbackUrl(apiBaseUrl, orgId);
  const initialParsed = initialData ? parseSlackConnectorState(initialData, fallbackCallbackUrl) : null;

  const { review, dialog } = useSettingsReview();
  const [draft, setDraft] = useState<SlackConnectionDraft>(() => initialParsed?.draft ?? { ...DEFAULT_DRAFT });
  const [saved,setSaved]=useState(draft);
  const dirty=JSON.stringify(saved)!==JSON.stringify(draft);
  useDraftNavigation(dirty);
  const accept=(value:typeof draft)=>{setSaved(value);setDraft(value);};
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
  const showHistory = loaded && !loading && !loadError;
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
      accept(parsed.draft);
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
        accept(parsed.draft);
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

  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const options = useRef<HTMLDetailsElement>(null);
  const saveConnection = async (e: FormEvent) => {
    e.preventDefault();
    if(!loaded || !dirty || loading || busy!==null) return;
    if (draft.enabled && !await review('Enable delivery')([
      'Send future messages to ' + draft.workspace_name + '?',
      'Meeting briefs · ' + channelDestination(draft.meeting_prep_channel_id || draft.default_channel_id),
      'Alerts · ' + channelDestination(draft.deal_alerts_channel_id || draft.default_channel_id),
      'Approvals · ' + channelDestination(draft.approvals_channel_id || draft.default_channel_id),
    ].join('\n'))) return;
    void run('save', async () => {
      const problem = validateSlackDraft(draft);
      if (problem) {
        if (options.current) options.current.open = true;
        throw new Error(problem);
      }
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
      accept(next.draft);
      setEditingWorkspace(false);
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
          'This is a test alert from CRM. No action is needed.',
        ...(channelId ? { channel_id: channelId } : {}),
      };
      if (!await review('Send test', false, true)([
        'Slack delivery','Workspace · '+saved.workspace_name,'Destination · '+channelDestination(channelId),
        'Delivery · '+(saved.enabled?'Live':'Paused'),
        deliveries[0]?.status==='failed' && '⚠ The last delivery failed. Check the channel before sending again.',
        'Send a test to '+channelDestination(channelId)+'?',body.headline,body.body_markdown,
      ].filter(Boolean).join('\n'))) return 'Test cancelled.';
      const json = await crmRequest('integrations/slack/notify', 'POST', body);
      const item = parseSlackDelivery(json.delivery);
      if (item) {
        setDeliveries((prev) => [item, ...prev.filter((d) => d.id !== item.id)].slice(0, 20));
      }
      setLoaded(true);
      return item && item.status !== 'unconfirmed'
        ? `Test alert ${item.status} to ${channelLabel(item.channel_id)}.`
        : 'Delivery unconfirmed. Check the channel before trying again.';
    });

  const removeConnection = () =>
    void run('delete', async () => {
      await crmRequest('integrations/slack', 'DELETE');
      accept({ ...DEFAULT_DRAFT });
      setConfigured(false);
      setUpdatedAt(null);
      setLoaded(true);
      return 'Slack integration disconnected.';
    });

  const channelField = ([key, label, id, placeholder]: typeof channels[number]) => (
            <Field key={key} label={label} htmlFor={'slack-' + id + '-channel'}>
              {isChannelId(saved[key]) ? <small>Channel name unavailable. Check the ID under More.</small> :
                <input className="crm-input" id={'slack-' + id + '-channel'} maxLength={65} placeholder={placeholder}
                  value={draft[key] ? '#' + draft[key].replace(/^#/, '') : ''}
                  onChange={e => setDraft({ ...draft, [key]: e.target.value.replace(/^#/, '').slice(0, 64) })} />}
            </Field>
          );

  if (proposal) {
    const pending = busy !== null || proposal.sending;
    const destination = saved.approvals_channel_id || saved.default_channel_id || '#crm-notifications';
    const close = () => { if (!pending) proposal.close(); };
    return <SidePanel title="Slack delivery" onClose={close} footer={<div className="crm-panel-buttons">
      <Button variant="ink" disabled={pending || !loaded || !configured || !saved.enabled} onClick={() => void proposal.submit()}>
        {proposal.sending ? 'Sending…' : 'Send proposal to Slack'}
      </Button>
      <Button variant="secondary" disabled={pending} onClick={close}>Close</Button>
    </div>}>
      {dialog}
      <PanelStatus loading={loading} loadError={loadError} onReload={() => void reload()} error={error} notice={notice}/>
      {loaded && !configured && <p>Connect Slack in Mail and services before sending.</p>}
      {loaded && configured && <div className="crm-setting-stack">
        <dl className="crm-plain-facts">
          <dt>Workspace</dt><dd>{saved.workspace_name}</dd>
          <dt>Destination</dt><dd style={{fontSize:".875rem"}}>{channelDestination(destination)}</dd>
          <dt>Delivery</dt><dd>{saved.enabled ? 'Live' : 'Paused'}</dd>
        </dl>
        <span><span className="font-medium">Proposal</span><small style={{display:'block'}}>{proposal.title}</small></span>
        <span><span className="font-medium">Recipient if approved</span><small style={{display:'block'}}>{proposal.recipient}</small></span>
        {deliveries[0]?.status === 'failed' && <>
          <Notice error title="The last delivery failed."/>
          <p className="crm-dim" style={{fontSize:".8125rem"}}>Check the channel before sending the proposal again.</p>
        </>}
        <button type="button" className="crm-btn" disabled={pending} onClick={sendTestAlert}>Send test</button>
        <ConfirmButton label="Disconnect" subject={saved.workspace_name+' and stop briefs, alerts and approvals here'}
          disabled={pending} onConfirm={removeConnection}/>
      </div>}
    </SidePanel>;
  }

  return (
    <section className="crm-setting-stack" aria-label="Native Slack connector" aria-busy={loading}>
      {dialog}
      <PageActions title="Mail and services">
            {configured && (
              <ConfirmButton
                label="Disconnect"
                subject={saved.workspace_name+' and stop briefs, alerts and approvals here'}
                disabled={busy !== null}
                onConfirm={removeConnection}
              />
            )}

        {dirty && <button className="crm-btn" disabled={busy!==null} onClick={()=>setDraft(saved)}>Discard</button>}
        <button type="submit" form="service-settings" className="crm-btn crm-btn-primary" disabled={!loaded || !dirty || loading || busy!==null}>Save</button>
      </PageActions>
      <PanelStatus
        loading={loading}
        loadError={loadError}
        onReload={() => void reload()}
        error={error}
        notice={notice}
      />

      <div className="crm-brand-review">
      <form id="service-settings" onSubmit={saveConnection} className="crm-setting-stack">
      <span className="crm-state" data-live={showHistory && configured && saved.enabled} data-tone={showHistory && configured && saved.enabled ? 'ok' : undefined}>
        {!showHistory ? 'Not known' : configured ? (saved.enabled ? 'Connected to ' : 'Paused · ') + saved.workspace_name : 'Not set up'}
      </span>
        <div className="crm-pairs">
          {channelField(channels[0])}
          <Field label="Minutes before a meeting" htmlFor="slack-prep-lead">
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
          {channelField(channels[1])}
          {channelField(channels[2])}
        </div>
        {channelField(channels[3])}
        <small>Approve and reject buttons work from Slack when interactive delivery is configured.</small>
        {(!configured || editingWorkspace) && <>
          <Field label="Workspace" htmlFor="slack-workspace-name">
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
        </>}
        <details ref={options} open={!configured || !draft.workspace_name.trim()} onInvalidCapture={e=>{e.currentTarget.open=true}}>
          <summary>More</summary>
          {configured && !editingWorkspace && <button type="button" className="crm-btn" onClick={()=>setEditingWorkspace(true)}>Edit workspace name</button>}
          <div className="crm-setting-stack">
        <label className="crm-checkbox-label">
          <Checkbox checked={draft.enabled} disabled={busy !== null}
            onCheckedChange={checked => setDraft({ ...draft, enabled: checked === true })} /> Send future messages
        </label>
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

        <div className="crm-form-grid">
          <Field label="Bot Credential Ref ($secretRef)" htmlFor="slack-bot-ref">
            <input
              id="slack-bot-ref"
              className="crm-input crm-mono"
              autoComplete="off"
              placeholder="env:CRM_SLACK_BOT_TOKEN or connect:slack/bot"
              value={draft.bot_credential_ref}
              onChange={(e) => setDraft((prev) => ({ ...prev, bot_credential_ref: e.target.value }))}
            />
          </Field>
          <Field label="Signing Secret Ref ($secretRef)" htmlFor="slack-signing-ref">
            <input
              id="slack-signing-ref"
              className="crm-input crm-mono"
              autoComplete="off"
              placeholder="env:CRM_SLACK_SIGNING_SECRET"
              value={draft.signing_secret_ref}
              onChange={(e) => setDraft((prev) => ({ ...prev, signing_secret_ref: e.target.value }))}
            />
          </Field>
          <Field label="Incoming Webhook Ref ($secretRef)" htmlFor="slack-webhook-ref">
            <input
              id="slack-webhook-ref"
              className="crm-input crm-mono"
              autoComplete="off"
              placeholder="env:CRM_SLACK_WEBHOOK_URL"
              value={draft.webhook_url_ref}
              onChange={(e) => setDraft((prev) => ({ ...prev, webhook_url_ref: e.target.value }))}
            />
          </Field>
        </div>

          {updatedAt && <p>Last updated {formatRelativeTime(updatedAt)}</p>}
          {channels.map(([key, label, id]) => (
            <Field key={key} label={label + ' · ID or name'} htmlFor={'slack-' + id + '-id'}>
              <input className="crm-input" id={'slack-' + id + '-id'} maxLength={64} value={draft[key]}
                onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
            </Field>
          ))}

        <div className="crm-form-footer">
          <div style={WRAP_ROW}>
            <button
              type="button"
              className="crm-btn"
              disabled={busy !== null || dirty || !configured}
              onClick={sendTestAlert}
            >
              {busy === 'test' ? 'Sending...' : 'Send test'}
            </button>
          </div>
        </div>
          <button type="button" className="crm-btn" disabled={dirty || loading || busy!==null} onClick={()=>void reload()}>Refresh</button>
          </div>
        </details>
      </form>

      <Card>
        <CardHeader><CardTitle>Recent messages</CardTitle></CardHeader>
        {deliveries.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0 }}>
            {showHistory && '0 logged. No Slack deliveries yet. Send a test alert to verify channel routing.'}
          </p>
        ) : (
          <ul className="crm-setting-stack" style={{padding:"1rem",margin:0,listStyle:"none"}} aria-label="Recent Slack deliveries">
            {deliveries.map(d=><li key={d.id}>
              <div style={SPREAD_ROW}>
                <span className="crm-state">{formatHumanLabel(d.event_kind)} · {deliveryStatusLabel(d.status)}</span>
                <small>{d.created_at ? formatShortDate(d.created_at) : '—'}</small>
              </div>
              <small className="crm-help">{channelLabel(d.channel_id)}</small>
              {isChannelId(d.channel_id) && <details><summary>For developers</summary>{d.channel_id}</details>}
              {d.error_message && <p>{d.error_message}</p>}
            </li>)}
          </ul>
        )}
      </Card>
      </div>
    </section>
  );
}
