'use client';

import { useSettingsReview } from './SettingsReview';
import { SettingsLoading } from './SettingsRows';
import {PageActions} from '@archwayai/ui/frame';
import {Button, Checkbox, DataTable} from '@archwayai/ui/ui';
import {SectionTabs, SettingsPanel} from './Settings';
import {mayLeaveDraft, useDraftNavigation} from '@/lib/draft-navigation';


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
    label: 'Inbound leads and scores',
    tagline: 'Get assignments, bookings and high-intent scores, including labeled simulations.',
    defaultName: 'Sales team',
    events: ['crm_lead_routed', 'crm_lead_scored_v1', 'crm_booking_created'],
  },
  {
    id: 'intent_spikes',
    label: 'Buying interest',
    tagline: 'Ping your sales channel when an account hits pricing, security, or trial milestones.',
    defaultName: 'Buying interest',
    events: ['crm_intent_signal_detected'],
  },
  {
    id: 'deal_room',
    label: 'Buyer questions and files',
    tagline: 'Alert deal owners the second a buyer uploads a PO, asks a question, or signs.',
    defaultName: 'Buyer questions',
    events: ['crm_deal_room_document_shared', 'crm_deal_room_comment_posted', 'crm_quote_accepted'],
  },
  {
    id: 'closed_won',
    label: 'Won deals and payments',
    tagline: 'Celebrate newly won deals and kick off agency or SaaS customer onboarding.',
    defaultName: 'Won deals',
    events: ['crm_deal_won', 'crm_quote_paid'],
  },
];

const CHANNEL_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'slack', label: 'Slack' },
  { value: 'discord', label: 'Discord' },
  { value: 'custom', label: 'Other signed address' },
];

function destination(url: string) {
  try { return new URL(url).hostname; } catch { return ''; }
}

const eventNames: Record<string, string> = {
  '*': 'All events',
  crm_lead_routed: 'New lead assignments',
  crm_lead_scored_v1: 'High-intent lead scores, including simulations',
  crm_booking_created: 'New bookings',
  crm_intent_signal_detected: 'Visitors who look ready to buy',
  crm_deal_room_document_shared: 'Files buyers share',
  crm_deal_room_comment_posted: 'Buyer questions',
  crm_quote_accepted: 'Accepted quotes',
  crm_deal_won: 'Deals won',
  crm_quote_paid: 'Paid quotes',
  crm_deal_stage_changed: 'Deals changing stage',
};
function events(values: string[]) {
  return values.map(value => eventNames[value] ?? 'Custom event').join(', ');
}

export function TeamAlertsStudioPanel() {
  const { review, dialog } = useSettingsReview();
  const [editing,setEditing] = useState<WebhookSubRow | null>(null);
  const [adding,setAdding] = useState(false);
  const [failed,setFailed] = useState(false);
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
        setFailed(false);
      } else setFailed(true);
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
    if (!name.trim()) return setErrorMsg('Enter a name.');
    if (!editing && (!cleanUrl.startsWith('https://') || !destination(cleanUrl))) {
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
    if (editing) {
      if (!await review('Save changes')([
        'Update ' + editing.name + '?',
        'Name · ' + name.trim(),
        'Destination · ' + (destination(editing.target_url) || 'Not known'),
        'Events · ' + events(eventTypes),
        'State · ' + editing.status,
      ].join('\n'))) return;
      setSaving(true);
      setErrorMsg(null);
      try {
        const response = await fetch('/api/crm/webhooks/' + encodeURIComponent(editing.id), {
          method:'PATCH', headers:{'content-type':'application/json'},
          body:JSON.stringify({name:name.trim(),event_types:eventTypes}),
        });
        const result = await response.json();
        if (!response.ok || !result?.ok) {
          setErrorMsg(result?.error?.message || 'Could not update this alert.');
          return;
        }
        close();
        await loadSubs();
      } catch {
        setErrorMsg('Could not confirm the update. Refresh before trying again.');
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!await review('Turn on alerts')([
      'Turn on '+name.trim()+' alerts?', 'CRM will send matching events to the chosen destination. Check the destination before enabling delivery.',
      'Destination · '+destination(cleanUrl), 'Events · '+events(eventTypes),
    ].join('\n'))) return;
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
      setAdding(false);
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
        setNotice(`Delivered live test alert to "${sub.name}"${d.http_status ? ' (HTTP '+d.http_status+')' : ''}.`);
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
    if (sub.status !== 'active' && !await review('Resume alerts')('Resume sending '+sub.name+' to '+(destination(sub.target_url)||'an unknown destination')+'? '+events(sub.event_types_json))) return;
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
      close();
      setNotice(`${nextStatus === 'active' ? 'Resumed' : 'Paused'} "${sub.name}".`);
      await loadSubs();
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (sub: WebhookSubRow) => {
    if (!await review('Delete alert', true)('Delete '+sub.name+'? Its alerts will stop.')) return;
    setBusyId(sub.id);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/webhooks/${encodeURIComponent(sub.id)}`, { method: 'DELETE' });
      if (!res.ok) {
        setErrorMsg(`Could not delete "${sub.name}".`);
        return;
      }
      close();
      setNotice(`Deleted "${sub.name}".`);
      await loadSubs();
    } finally {
      setBusyId(null);
    }
  };


  const initial = TEAM_ALERT_PRESETS[0]!;
  const close = () => {
    setEditing(null); setAdding(false); setChannel('slack'); setName(initial.defaultName); setEventsCsv(initial.events.join(', '));
    setTargetUrl('');setPresetId(initial.id);setErrorMsg(null);
  };
  const selected = eventsCsv.split(/[,\n]/).map(entry => entry.trim()).filter(Boolean);
  const primary = ['crm_lead_routed','crm_intent_signal_detected','crm_deal_room_comment_posted','crm_deal_won'];
  const choices = [...new Set([...primary, ...selected])];
  const check = (event:string) => <label className="crm-checkbox-label" key={event}>
    <Checkbox checked={selected.includes(event)} onCheckedChange={checked => setEventsCsv(
      (checked ? [...selected, event] : selected.filter(item => item !== event)).join(', ')
    )}/> {events([event])}
  </label>;
  const changed = editing ? name!==editing.name || eventsCsv!==editing.event_types_json.join(', ') :
    Boolean(targetUrl || name!==initial.defaultName || channel!=='slack' || eventsCsv!==initial.events.join(', '));
  return <>
    {dialog}
      <PageActions title="Alerts">

      <Button variant={adding?'secondary':'ink'} disabled={adding} onClick={()=>{close();setAdding(true);setNewSecret(null);}}>New alert</Button>
    </PageActions>
    {notice && <p role="status">{notice}</p>}
    {!adding && errorMsg && <p role="alert">{errorMsg}</p>}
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
            <code className="crm-mono" style={{ fontSize: '0.75rem', wordBreak: 'break-all', userSelect:'all' }}>
              {newSecret.secret}
            </code>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={async () => {
              try {await navigator.clipboard.writeText(newSecret.secret);} catch {setErrorMsg('Select the signing secret above and copy it manually.');return;}
              setCopiedSecret(true);
              window.setTimeout(() => setCopiedSecret(false), 2000);
            }}
          >
            {copiedSecret ? 'Copied' : 'Copy Secret'}
          </button>
        </div>
      )}


    {adding && <SettingsPanel title={editing?'Edit alert':'New alert'} submit={handleCreate} busy={saving || !!busyId}
      close={close} action={editing?'Save':'Add alert'} error={errorMsg} dirty={changed}>
        <div className="crm-paired-fields" style={{alignItems:"start"}}>
          <div className="crm-form-field">
            <label htmlFor="wh-name" className="crm-form-label">Name</label>
            <input
              id="wh-name" style={{height:"2rem",alignSelf:"start"}}
              className="crm-input"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="crm-form-field">
            {editing ? <span>Destination<small style={{display:'block',overflowWrap:'anywhere'}}>{destination(editing.target_url) || 'Not known'}</small></span> : <>
            <label htmlFor="wh-channel" className="crm-form-label">Send to</label>
            <CrmSelect
              id="wh-channel"
              ariaLabel="Webhook destination format"
              value={channel}
              options={CHANNEL_OPTIONS}
              onChange={handleChannelChange}
            /><small>Or Discord, Zapier, Make or your own service.</small></>}
          </div>
        </div>
          {!editing && <div className="crm-form-field">
            <label htmlFor="wh-url" className="crm-form-label">{channel === 'custom' ? 'Web address' : 'Web address from '+(channel === 'slack' ? 'Slack' : 'Discord')}</label>
            <input
              id="wh-url"
              type="password" autoComplete="new-password"
              className="crm-input crm-mono"
              required
              placeholder={channel === 'slack' ? 'https://hooks.slack.example/services/T0/B0' : 'https://…'}
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
            />
          </div>}
          <div className="crm-form-field">
            <strong className="crm-form-label">Tell it about</strong>
            {choices.map(check)}
            <details><summary>More</summary>
            <div className="crm-setting-stack">
            <span>Start from</span>
      <CrmSelect ariaLabel="Alert preset" value={presetId} options={TEAM_ALERT_PRESETS.map(p=>({value:p.id,label:p.label}))}
        onChange={id=>{const preset=TEAM_ALERT_PRESETS.find(p=>p.id===id);if(preset)applyPreset(preset);}}/>
            {[...new Set(TEAM_ALERT_PRESETS.flatMap(p=>p.events))].filter(event=>!choices.includes(event)).map(check)}
            <label>Subscribed CRM events
              <input id="wh-events" className="crm-input crm-mono" value={eventsCsv} onChange={e=>setEventsCsv(e.target.value)}/>
            </label>
            </div>
            </details>
            {editing && <div className="crm-panel-buttons">
              <Button type="button" variant="secondary" disabled={saving || !!busyId || changed} onClick={()=>void handleToggleStatus(editing)}>{editing.status==='active'?'Pause':'Resume'}</Button>
              <Button type="button" variant="secondary" disabled={saving || !!busyId || changed} onClick={()=>void handleDelete(editing)}>Delete</Button>
            </div>}
          </div>

    {targetUrl && <p>Sends to {destination(targetUrl) || "an invalid address"}</p>}
    </SettingsPanel>}
    {failed ? <p role="alert">Could not read alerts. <Button variant="secondary" onClick={()=>void loadSubs()}>Try again</Button></p>
      : loading ? <SettingsLoading label="Alerts" /> : subs.length ? <DataTable label="Alerts" rows={subs} rowId={row=>row.id} columns={[
        {id:'alert',label:'Alert',phone:'primary',cell:row=><><span title={row.name}>{row.name}</span>{row.status!=="active" && <small>{row.status === "paused" ? "Paused" : row.status === "disabled" ? "Disabled" : "Not known"}</small>}</>},
        {id:'destination',label:'Sends to',phone:'state',cell:row=>{try{const host=new URL(row.target_url).hostname;return host==='hooks.slack.com'?'Slack':host==='discord.com'?'Discord':'Your own service';}catch{return '—';}}},
        {id:'about',label:'About',phone:'secondary',cell:row=><>{events(row.event_types_json ?? []) || 'Unknown'}
          {row.event_types_json?.some(event=>!eventNames[event]) && <details><summary>For developers</summary>{row.event_types_json.join(', ')}</details>}</>},
      ]} rowActions={row=><>
        <Button variant="secondary" disabled={!!busyId || adding} onClick={()=>void handleTest(row)}>Send test</Button>
        <Button variant="secondary" disabled={!!busyId || adding} onClick={()=>{
          close();
          setEditing(row);
          setName(row.name);
          setEventsCsv(row.event_types_json.join(', '));
          setAdding(true);
        }}>Edit</Button>
      </>}/> : <p>No alerts yet</p>}
    <section className="crm-card crm-setting-stack">
      <a className="font-medium" href="/today#notices">Your own notices</a>
      <small className="crm-help">The bell at the top</small>
    </section>
    {!adding && <details><summary>More</summary>
      <Button variant="secondary" disabled={loading || !!busyId} onClick={()=>void loadSubs()}>Refresh</Button>
    </details>}
  </>;
}
