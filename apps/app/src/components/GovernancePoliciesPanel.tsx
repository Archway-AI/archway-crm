'use client';

import { useSettingsReview } from './SettingsReview';
import {PageActions} from '@archwayai/ui/frame';
import {Button, Card, CardHeader, CardTitle, CardDescription, DataTable, Disclosure, SidePanel, Switch} from '@archwayai/ui/ui';
import {SectionTabs, SettingsPanel} from './Settings';
import {mayLeaveDraft, useDraftNavigation} from '@/lib/draft-navigation';


import { useState, type FormEvent } from 'react';
import { Bot, Lock, Plug, Plus, RotateCcw, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { asObject, asText, crmRequest, type JsonObject } from '@/components/RevenueAgentDrawer';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  ConfirmButton,
  Field,
  LIST,
  PanelStatus,
  ROW,
  TabButtons,
  WRAP_PILL,
  WRAP_ROW,
  asId,
  asRows,
  crmSend,
  useCrmAction,
  useCrmLoad,
} from '@/components/KnowledgeSkillsPanel';
import { formatShortDate, formatHumanLabel, formatRelativeTime } from '@/lib/format';

export const POLICY_DOMAINS = [
  { id: 'data_model', label: 'Fields and stages', hint: 'Objects, fields, and pipelines' },
  { id: 'playbooks', label: 'Playbooks', hint: 'Create and change playbooks' },
  { id: 'connectors', label: 'Connections', hint: 'Add and remove connections' },
  { id: 'deletion', label: 'Archive records', hint: 'Move records to Archived' },
] as const;

const policyRows = [...POLICY_DOMAINS, {id:'records',label:'Edit records',hint:'Set record access in Roles'}] as const;

export const POLICY_CHANNELS = [
  { id: 'in_app', label: 'In the app' },
  { id: 'agents', label: 'By agents' },
  { id: 'api', label: 'By other software' },
] as const;

const POLICY_LEVELS: Record<string, string> = {
  owners_only: 'Owners only',
  owners_and_admins: 'Owners and admins',
  no_one: 'No one',
};

const POLICY_LEVEL_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'owners_only', label: 'Owners only' },
  { value: 'owners_and_admins', label: 'Owners and admins' },
  { value: 'no_one', label: 'No one' },
];

export function formatPolicyLevel(level: string): string {
  return POLICY_LEVELS[level] ?? formatHumanLabel(level, 'Not set');
}

export function formatDeletedAge(iso: string): string {
  return Number.isNaN(Date.parse(iso)) ? 'Deletion date unknown' : `Deleted ${formatRelativeTime(iso)}`;
}

type PolicyMatrix = Record<string, string>;
const cellKey = (domain: string, channel: string) => `${domain}:${channel}`;

/** Accepts rows of `{ domain, channel, level }` or a nested `{ domain: { channel: level } }` map. */
export function parsePolicyMatrix(json: JsonObject): PolicyMatrix {
  const matrix: PolicyMatrix = {};
  const rows = asRows(json.policies);
  const nested = asObject(json.policies ?? json.matrix);
  for (const { id: domain } of POLICY_DOMAINS) {
    for (const { id: channel } of POLICY_CHANNELS) {
      const row = rows.find((r) => r.domain === domain && r.channel === channel);
      const level = asText(row?.level, row?.policy_level, asObject(nested[domain])[channel]);
      if (level) matrix[cellKey(domain, channel)] = level;
    }
  }
  return matrix;
}

const SECRET_REF_RE = /^(connect:[\w.-]+\/[\w.-]+|env:[A-Za-z_]\w*)$/;

/** Returns the first problem with a new connector, or null when it can be sent. */
export function connectorDraftProblem(draft: { slug: string; endpointUrl: string; credentialRef: string }): string | null {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(draft.slug)) return 'Use lowercase letters, numbers, hyphens, or underscores in the slug.';
  let url: URL;
  try {
    url = new URL(draft.endpointUrl);
  } catch {
    return 'Enter a full https:// endpoint URL.';
  }
  if (url.protocol !== 'https:') return 'The endpoint URL must start with https://.';
  if (url.username || url.password) return 'Remove the credentials from the endpoint URL and use a credential reference.';
  if (draft.credentialRef && !SECRET_REF_RE.test(draft.credentialRef)) {
    return 'Use a credential reference such as connect:profile/binding or env:NAME. Never paste a raw key.';
  }
  return null;
}

export function GovernancePoliciesPanel({
  bootstrap,
  deferLoad = false,
}: {
  bootstrap?: {
    governance_policy?: JsonObject | null;
    agent_settings?: JsonObject | null;
    mcp_connectors?: JsonObject | null;
    deleted_items?: JsonObject | null;
  } | null;
  deferLoad?: boolean;
} = {}) {
  return (
    <div className="crm-section">
      <ChannelPolicySection initialJson={bootstrap?.governance_policy ?? null} deferLoad={deferLoad} />
      <AgentAutonomySection initialJson={bootstrap?.agent_settings ?? null} deferLoad={deferLoad} />
      <McpConnectorsSection initialJson={bootstrap?.mcp_connectors ?? null} deferLoad={deferLoad} />
      <DeletedItemsSection initialJson={bootstrap?.deleted_items ?? null} deferLoad={deferLoad} />
    </div>
  );
}

export function ChannelPolicySection({ initialJson, deferLoad }: { initialJson?: JsonObject | null; deferLoad?: boolean }) {
  const { data: original, setData: setOriginal, loadError, reload } = useCrmLoad('governance/policies', parsePolicyMatrix, {
    initialJson,
    defer: deferLoad,
  });
  const { busy, error, notice, run } = useCrmAction();

  const { review, dialog } = useSettingsReview();
  const [draft,setDraft] = useState<PolicyMatrix>({});
  const matrix = original && {...original,...draft};
  const dirty = Object.keys(draft).some(key=>draft[key]!==original?.[key]);
  useDraftNavigation(dirty);
  const save = () =>
    run('save', async () => {
      const policies = POLICY_DOMAINS.flatMap(({ id: domain }) =>
        POLICY_CHANNELS.flatMap(({ id: channel }) => {
          const level = matrix?.[cellKey(domain, channel)];
          return level && level !== original?.[cellKey(domain,channel)] ? [{ domain, channel, level }] : [];
        }),
      );
      const changes = policies.map(p => [
        POLICY_DOMAINS.find(d => d.id === p.domain)?.label,
        POLICY_CHANNELS.find(c => c.id === p.channel)?.label,
        formatPolicyLevel(p.level),
      ].join(' · '));
      if (!await review('Save changes')(['Change organization rules?', 'Changes apply immediately to the selected channels.', ...changes].join('\n'))) return 'Changes not saved.';
      await crmSend('governance/policies', 'PUT', { policies });
      setOriginal(matrix); setDraft({});
      return 'Change rules saved.';
    });

  return (
    <section aria-label="Channel governance policy">
      {dialog}
      <PageActions title="Roles">
        {dirty && <Button variant="secondary" disabled={!!busy} onClick={()=>setDraft({})}>Discard</Button>}
        <Button variant="ink" disabled={!dirty || !!busy} onClick={()=>void save()}>Save</Button>
      </PageActions>

      <PanelStatus loading={!matrix} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {matrix && (
        <DataTable label="Organization rules" rows={[...policyRows]} rowId={d=>d.id} columns={[
            {id:'change',label:'Change',width:'42%',phone:'primary',cell:d=><span title={d.hint}>{d.label}</span>},
            ...POLICY_CHANNELS.map(channel=>({
              id:channel.id,label:channel.label,phone:'extra' as const,
              cell:(domain:typeof policyRows[number])=>{
                  if (domain.id === 'records') return channel.id === 'in_app'
                    ? <a className="crm-btn crm-btn-sm" href="/catalog?tab=rbac&view=Roles">Roles</a> : '—';
                  const key = cellKey(domain.id, channel.id);
                  const level = matrix[key] ?? '';
                  const cellOptions: readonly CrmSelectOption[] =
                    level && !(level in POLICY_LEVELS)
                      ? [{ value: level, label: formatPolicyLevel(level), disabled: true }, ...POLICY_LEVEL_OPTIONS]
                      : POLICY_LEVEL_OPTIONS;
                  const selectId = `gov-policy-${domain.id}-${channel.id}`;
                  return (
                    <>
                      <CrmSelect
                        id={selectId}
                        ariaLabel={`${domain.label}, ${channel.label}`}
                        size="sm"
                        style={{ width: 'fit-content', maxWidth:'100%', fontSize:13, fontWeight:500 }}
                        value={level}
                        options={cellOptions}
                        placeholder="Not set"
                        disabled={busy !== null}
                        onChange={(value) => setDraft({ ...draft, [key]: value })}
                      />
                    </>
                  );
              }
            }))
          ]}/>
      )}
    </section>
  );
}

const AUTONOMY_SETTINGS = [
  { id: 'record_edits', label: 'Record edits', auto: 'auto_run', autoLabel: 'Auto-run' },
  { id: 'external_calls', label: 'Calls to other services', auto: 'auto_approve', autoLabel: 'Auto-approve' },
] as const;

type AutonomySettings = Record<(typeof AUTONOMY_SETTINGS)[number]['id'], string>;

/** Anything other than the exact automatic value counts as asking every time. */
function parseAutonomy(json: JsonObject): AutonomySettings {
  const settings = { ...json, ...asObject(json.settings) };
  return {
    record_edits: settings.record_edits === 'auto_run' ? 'auto_run' : 'ask',
    external_calls: settings.external_calls === 'auto_approve' ? 'auto_approve' : 'ask',
  };
}

export function AgentAutonomySection({ initialJson, deferLoad }: { initialJson?: JsonObject | null; deferLoad?: boolean }) {
  const { data: settings, setData, loadError, reload } = useCrmLoad('agent/settings', parseAutonomy, {
    initialJson,
    defer: deferLoad,
  });
  const { busy, error, notice, run } = useCrmAction();

  const change = (label: string, next: AutonomySettings) =>
    run('save', async () => {
      const changes = Object.fromEntries(Object.entries(next).filter(([key,value])=>settings?.[key as keyof AutonomySettings]!==value));
      await crmSend('agent/settings', 'PUT', changes);
      setData(next);
      return `${label} updated.`;
    });

  return (
    <>
    <Card aria-label="My agent autonomy">
      <CardHeader><CardTitle>Agents acting for you</CardTitle><CardDescription>Only for you</CardDescription></CardHeader>
      <PanelStatus loading={!settings} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {settings &&
        AUTONOMY_SETTINGS.map((s) => (
          <label key={s.id} className="crm-lookup-row">
            <span>Ask me every time<small>{s.id === 'record_edits'
              ? 'Before an agent changes records in your name'
              : 'Before an agent calls another service in your name'}</small></span>
              <Switch aria-label={s.label+' · Ask every time'} checked={settings[s.id]==='ask'} disabled={busy!==null}
                onCheckedChange={ask=>{
                  if(ask || window.confirm('Allow '+s.label+' without asking you first?')) void change(s.label,{...settings,[s.id]:ask?'ask':s.auto});
                }}/>
          </label>
        ))}
    </Card>
    <p className="crm-dim">Archiving always asks first. Archived records can be brought back.</p>
    </>
  );
}

interface McpConnector {
  slug: string;
  name: string;
  endpoint: string;
  transport: string;
  credentialRef: string;
  toolsFound: string;
  allowInPlaybooks: boolean;
}

export function toolSummary(row: JsonObject): string {
  const tools = row.discovered_tools ?? row.discovered_tools_json ?? row.tools;
  if (Array.isArray(tools)) {
    const names = tools.map(tool => typeof tool === 'string' ? tool : asText(asObject(tool).name)).filter(Boolean);
    return String(tools.length) + (names.length ? ' · ' + names.join(', ') : '');
  }
  const count = row.discovered_tool_count ?? row.tool_count;
  return (typeof count === 'number' || typeof count === 'string') && /^\d+$/.test(String(count)) ? String(count) : 'Not known';
}

function parseConnectors(json: JsonObject): McpConnector[] {
  return asRows(json.connectors, json.items)
    .map((row) => {
      return {
        slug: asText(row.slug),
        name: asText(row.name) || asText(row.slug),
        endpoint: asText(row.endpoint_url, row.endpoint, row.url),
        transport: asText(row.transport),
        credentialRef: asText(row.credential_ref),
        toolsFound: toolSummary(row),
        allowInPlaybooks: row.allow_in_playbooks === true,
      };
    })
    .filter((c) => c.slug);
}

const EMPTY_CONNECTOR = { slug: '', name: '', endpointUrl: '', credentialRef: '' };

export function McpConnectorsSection({ initialJson, deferLoad }: { initialJson?: JsonObject | null; deferLoad?: boolean }) {
  const { data: connectors, loadError, reload } = useCrmLoad('connectors/mcp', parseConnectors, {
    initialJson,
    defer: deferLoad,
  });
  const { busy, error, notice, run } = useCrmAction();
  const [selected, setSelected] = useState<string | null>(null);
  const tool = connectors?.find(c=>c.slug === selected);
  const [draft, setDraft] = useState<typeof EMPTY_CONNECTOR | null>(null);

  useDraftNavigation(!!draft && Object.values(draft).some(Boolean));
  const register = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    const saved = await run('register', async () => {
      const slug = draft.slug.trim();
      const endpointUrl = draft.endpointUrl.trim();
      const credentialRef = draft.credentialRef.trim();
      const problem = connectorDraftProblem({ slug, endpointUrl, credentialRef });
      if (problem) throw new Error(problem);
      const name = draft.name.trim() || slug;
      await crmRequest('connectors/mcp', 'POST', { slug, name, endpoint_url: endpointUrl, credential_ref: credentialRef || undefined });
      await reload();
      return `Registered ${name}. Discover its tools next.`;
    });
    if (saved) setDraft(null);
  };

  const discover = (c: McpConnector) =>
    run(`discover:${c.slug}`, async () => {
      await crmRequest(`connectors/mcp/${encodeURIComponent(c.slug)}/discover`, 'POST');
      await reload();
      return `Tool discovery finished for ${c.name}.`;
    });

  const remove = (c: McpConnector) =>
    run(`remove:${c.slug}`, async () => {
      await crmSend(`connectors/mcp/${encodeURIComponent(c.slug)}`, 'DELETE');
      await reload();
      return `Removed ${c.name}.`;
    });

  return (
    <section aria-label="Other tools">
      <PageActions title="Mail and services">
        <Button variant="ink" disabled={!!draft || busy!==null} onClick={()=>setDraft(EMPTY_CONNECTOR)}>Add a tool</Button>
      </PageActions>
      <PanelStatus loading={!connectors} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />

      {draft && (
        <SettingsPanel title="Add a tool" submit={register} close={()=>setDraft(null)} dirty={draft!==EMPTY_CONNECTOR} busy={!!busy} error={error} action="Register connector">
          <div className="crm-form-grid">
            <Field label="Short name" htmlFor="mcp-conn-slug">
              <input id="mcp-conn-slug" className="crm-input crm-mono" required placeholder="helpdesk" value={draft.slug} onChange={(e) => setDraft({ ...draft, slug: e.target.value })} />
            </Field>
            <Field label="Name" htmlFor="mcp-conn-name">
              <input id="mcp-conn-name" className="crm-input" placeholder="Archway Helpdesk" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </Field>
            <Field label="Endpoint URL" htmlFor="mcp-conn-endpoint">
              <input
                id="mcp-conn-endpoint"
                className="crm-input crm-mono"
                type="url"
                required
                placeholder="https://mcp.example.com/mcp"
                value={draft.endpointUrl}
                onChange={(e) => setDraft({ ...draft, endpointUrl: e.target.value })}
              />
            </Field>
            <Disclosure summary="For developers"><Field label="Credential reference (optional)" htmlFor="mcp-conn-cred">
              <input
                id="mcp-conn-cred"
                className="crm-input crm-mono"
                autoComplete="off"
                placeholder="connect:profile/binding"
                value={draft.credentialRef}
                onChange={(e) => setDraft({ ...draft, credentialRef: e.target.value })}
              />
            </Field>
            <p>Use connect:profile/binding or env:NAME, never the key itself.</p></Disclosure>
          </div>
        </SettingsPanel>
      )}

      {connectors?.length === 0 && <p className="crm-muted" style={{ margin: 0 }}>No other services yet.</p>}
      {connectors && connectors.length > 0 && (
        <DataTable label="Other tools" rows={connectors} rowId={c=>c.slug} onOpen={c=>setSelected(c.slug)} columns={[
          {id:'tool',label:'Tool the Assistant can use',width:'30%',phone:'primary',cell:c=>c.transport !== 'archway_estate' ? c.name : c.name.replace(/\s+\([a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+\)$/, '') || c.name},
          {id:'address',label:'Address',width:'31%',phone:'secondary',cell:c=>URL.canParse(c.endpoint)?new URL(c.endpoint).origin:'—'},
          {id:'key',label:'Key',width:'14%',phone:'value',cell:c=>c.credentialRef?'Stored':'None'},
        ]} rowActions={c=><>
            <Button variant="secondary" disabled={busy!==null} onClick={()=>void discover(c)}>See what it can do</Button>
            <ConfirmButton label="Remove" subject={c.name+' and stop access to its tools'} disabled={busy!==null} onConfirm={()=>void remove(c)}/>
          </>}/>
      )}
      {tool && <SidePanel title="Outside tools" onClose={()=>{if(!busy)setSelected(null)}}>
        <div className="crm-setting-stack">
          <label className="crm-form-field">Service<input className="crm-input" readOnly value={tool.name}/></label>
          <label className="crm-form-field">Address<input className="crm-input" readOnly value={URL.canParse(tool.endpoint) ? new URL(tool.endpoint).origin : 'Not known'}/></label>
          <div style={{fontWeight:500}}>Tools found<p className="crm-help" style={{fontWeight:400}}>{tool.toolsFound}</p></div>
          {error && <p role="alert">{error}</p>}
          {notice && <p role="status">{notice}</p>}
          <button type="button" className="crm-btn" disabled={busy!==null} onClick={()=>void discover(tool)}>Discover tools</button>
          <ConfirmButton label="Remove access" subject={tool.name+' and stop access to its tools'} disabled={busy!==null} onConfirm={()=>void remove(tool)}/>
          <Disclosure summary="For developers">
            <dl className="crm-access-metrics">
              <dt>Full name</dt><dd>{tool.name}</dd>
              <dt>Identifier</dt><dd>{tool.slug}</dd>
              <dt>Transport</dt><dd>{tool.transport || 'Not known'}</dd>
              <dt>Allowed in playbooks</dt><dd>{tool.allowInPlaybooks ? 'Yes' : 'No'}</dd>
            </dl>
          </Disclosure>
        </div>
      </SidePanel>}
    </section>
  );
}

interface DeletedItem {
  id: string;
  objectSlug: string;
  title: string;
  deletedAt: string;
}

function parseDeletedItems(json: JsonObject): DeletedItem[] {
  return asRows(json.items, json.deleted_items, json.records)
    .map((row) => ({
      id: asId(row.record_id, row.id),
      objectSlug: asText(row.object_slug, row.object),
      title: asText(row.title, row.display_name, row.name) || 'Untitled record',
      deletedAt: asText(row.archived_at, row.deleted_at),
    }))
    .filter((i) => i.id && i.objectSlug);
}

export function DeletedItemsSection({ initialJson, deferLoad }: { initialJson?: JsonObject | null; deferLoad?: boolean }) {
  const { data: items, loadError, reload } = useCrmLoad('deleted-items', parseDeletedItems, {
    initialJson,
    defer: deferLoad,
  });
  const { busy, error, notice, run } = useCrmAction();

  const { review, dialog } = useSettingsReview();
  const restore = (item: DeletedItem) =>
    run(`${item.objectSlug}:${item.id}`, async () => {
      try {
        await crmRequest(`objects/${encodeURIComponent(item.objectSlug)}/records/${encodeURIComponent(item.id)}/restore`, 'POST');
      } finally {
        await reload();
      }
      return `Restored ${item.title}.`;
    });

  return <>
    {dialog}
    <PanelStatus loading={!items} loadError={loadError} onReload={()=>void reload()} error={error} notice={notice}/>
    {items && (items.length ? <DataTable label="Archived" rows={items} rowId={r=>r.objectSlug+r.id} columns={[
      {id:'name',label:'Record',phone:'primary',cell:r=>r.title},
      {id:'kind',label:'Kind',phone:'secondary',cell:r=>formatHumanLabel(r.objectSlug)},
      {id:'when',label:'When',phone:'value',cell:r=>formatShortDate(r.deletedAt)},
      {id:'restore',align:'right',width:'12%',label:'',phone:'state',cell:r=><Button variant="secondary" disabled={!!busy} aria-label={'Restore '+r.title} onClick={async()=>{const kind=formatHumanLabel(r.objectSlug);
        if(await review('Restore '+kind.toLowerCase())([
          'Restore '+r.title+'?', 'This '+kind.toLowerCase()+' will return to '+(r.objectSlug==='person'?'People':'the active list')+'. Refresh the list if somebody else has already restored it.',
          'Record type · '+kind,'Archived · '+(r.deletedAt?formatShortDate(r.deletedAt):'Not known'),
        ].join('\n')))void restore(r);}}>Restore</Button>},
    ]}/> : <p>Nothing archived yet.</p>)}
  </>;
}
