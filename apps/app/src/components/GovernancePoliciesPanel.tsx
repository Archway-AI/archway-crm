'use client';

import { useState, type FormEvent } from 'react';
import { Bot, Lock, Plug, Plus, RotateCcw, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { asObject, asText, crmRequest, type JsonObject } from '@/components/RevenueAgentDrawer';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  CARD,
  ConfirmButton,
  Field,
  LIST,
  PanelHeading,
  PanelStatus,
  ROW,
  SPREAD_ROW,
  TabButtons,
  WRAP_PILL,
  WRAP_ROW,
  asId,
  asRows,
  crmSend,
  useCrmAction,
  useCrmLoad,
} from '@/components/KnowledgeSkillsPanel';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

export const POLICY_DOMAINS = [
  { id: 'data_model', label: 'Data Model', hint: 'Objects, fields, and pipelines' },
  { id: 'playbooks', label: 'Playbooks', hint: 'Create and change playbooks' },
  { id: 'connectors', label: 'Connectors', hint: 'Add and remove connections' },
  { id: 'deletion', label: 'Deletion', hint: 'Move records to Deleted Items' },
] as const;

export const POLICY_CHANNELS = [
  { id: 'in_app', label: 'In App' },
  { id: 'agents', label: 'Agents' },
  { id: 'api', label: 'API' },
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

function ChannelPolicySection({ initialJson, deferLoad }: { initialJson?: JsonObject | null; deferLoad?: boolean }) {
  const { data: matrix, setData: setMatrix, loadError, reload } = useCrmLoad('governance/policies', parsePolicyMatrix, {
    initialJson,
    defer: deferLoad,
  });
  const { busy, error, notice, run } = useCrmAction();

  const save = () =>
    run('save', async () => {
      const policies = POLICY_DOMAINS.flatMap(({ id: domain }) =>
        POLICY_CHANNELS.flatMap(({ id: channel }) => {
          const level = matrix?.[cellKey(domain, channel)];
          return level ? [{ domain, channel, level }] : [];
        }),
      );
      await crmSend('governance/policies', 'PUT', { policies });
      return 'Channel policy saved.';
    });

  return (
    <section className="crm-card" style={CARD} aria-label="Channel governance policy">
      <PanelHeading icon={<ShieldCheck size={16} aria-hidden="true" />} title="Channel Governance Policy" />
      <p className="crm-muted" style={{ margin: 0 }}>Choose who can make each kind of change, by channel.</p>
      <PanelStatus loading={!matrix} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {matrix && (
        <div className="crm-form-panel">
          <div style={LIST}>
            {POLICY_DOMAINS.map((domain) => (
              <div
                key={domain.id}
                role="group"
                aria-label={domain.label}
                className="crm-form-grid"
                style={{
                  ...ROW,
                  backgroundColor: 'var(--ds-card)',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10.5rem), 1fr))',
                  alignItems: 'end',
                }}
              >
                <div style={{ minWidth: 0, alignSelf: 'center' }}>
                  <strong style={{ fontSize: '0.875rem' }}>{domain.label}</strong>
                  <div className="crm-dim">{domain.hint}</div>
                </div>
                {POLICY_CHANNELS.map((channel) => {
                  const key = cellKey(domain.id, channel.id);
                  const level = matrix[key] ?? '';
                  const cellOptions: readonly CrmSelectOption[] =
                    level && !(level in POLICY_LEVELS)
                      ? [{ value: level, label: formatPolicyLevel(level), disabled: true }, ...POLICY_LEVEL_OPTIONS]
                      : POLICY_LEVEL_OPTIONS;
                  const selectId = `gov-policy-${domain.id}-${channel.id}`;
                  return (
                    <Field key={channel.id} label={channel.label} htmlFor={selectId}>
                      <CrmSelect
                        id={selectId}
                        ariaLabel={`${domain.label}, ${channel.label}`}
                        size="sm"
                        style={{ width: '100%' }}
                        value={level}
                        options={cellOptions}
                        placeholder="Not set"
                        disabled={busy !== null}
                        onChange={(value) => setMatrix({ ...matrix, [key]: value })}
                      />
                    </Field>
                  );
                })}
              </div>
            ))}
          </div>
          <div className="crm-form-footer">
            <span className="crm-dim">Changes apply immediately across In App, Agents, and API traffic.</span>
            <button type="button" className="crm-btn crm-btn-primary" disabled={busy !== null || Object.keys(matrix).length === 0} onClick={() => void save()}>
              {busy ? 'Saving...' : 'Save Channel Policy'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

const AUTONOMY_SETTINGS = [
  { id: 'record_edits', label: 'Record edits', auto: 'auto_run', autoLabel: 'Auto-run' },
  { id: 'external_calls', label: 'External HTTP & MCP calls', auto: 'auto_approve', autoLabel: 'Auto-approve' },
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

function AgentAutonomySection({ initialJson, deferLoad }: { initialJson?: JsonObject | null; deferLoad?: boolean }) {
  const { data: settings, setData, loadError, reload } = useCrmLoad('agent/settings', parseAutonomy, {
    initialJson,
    defer: deferLoad,
  });
  const { busy, error, notice, run } = useCrmAction();

  const change = (label: string, next: AutonomySettings) =>
    run('save', async () => {
      await crmSend('agent/settings', 'PUT', next);
      setData(next);
      return `${label} updated.`;
    });

  return (
    <section className="crm-card" style={CARD} aria-label="My agent autonomy">
      <PanelHeading icon={<Bot size={16} aria-hidden="true" />} title="My Agent Autonomy" />
      <p className="crm-muted" style={{ margin: 0 }}>These settings apply only to agents acting for you.</p>
      <PanelStatus loading={!settings} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {settings &&
        AUTONOMY_SETTINGS.map((s) => (
          <div key={s.id} style={SPREAD_ROW}>
            <span style={{ fontSize: '0.875rem', fontWeight: 500, minWidth: 0 }}>{s.label}</span>
            <TabButtons
              label={s.label}
              options={[{ id: 'ask', label: 'Ask every time' }, { id: s.auto as string, label: s.autoLabel }]}
              value={settings[s.id]}
              disabled={busy !== null}
              onChange={(value) => void change(s.label, { ...settings, [s.id]: value })}
            />
          </div>
        ))}
      <div className="crm-subtle-banner" style={{ justifyContent: 'flex-start', flexWrap: 'nowrap' }}>
        <Lock size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span style={{ minWidth: 0 }}>Deletes always require confirmation and soft-delete to Deleted Items.</span>
      </div>
    </section>
  );
}

interface McpConnector {
  slug: string;
  name: string;
  endpoint: string;
  transport: string;
  credentialRef: string;
  toolCount: number | null;
  allowInPlaybooks: boolean;
}

function parseConnectors(json: JsonObject): McpConnector[] {
  return asRows(json.connectors, json.items)
    .map((row) => {
      const tools = row.discovered_tools ?? row.discovered_tools_json ?? row.tools;
      const count = row.discovered_tool_count ?? row.tool_count;
      return {
        slug: asText(row.slug),
        name: asText(row.name) || asText(row.slug),
        endpoint: asText(row.endpoint_url, row.endpoint, row.url),
        transport: asText(row.transport),
        credentialRef: asText(row.credential_ref),
        toolCount: Array.isArray(tools) ? tools.length : count == null ? null : Number(count) || 0,
        allowInPlaybooks: row.allow_in_playbooks === true,
      };
    })
    .filter((c) => c.slug);
}

const EMPTY_CONNECTOR = { slug: '', name: '', endpointUrl: '', credentialRef: '' };

function McpConnectorsSection({ initialJson, deferLoad }: { initialJson?: JsonObject | null; deferLoad?: boolean }) {
  const { data: connectors, loadError, reload } = useCrmLoad('connectors/mcp', parseConnectors, {
    initialJson,
    defer: deferLoad,
  });
  const { busy, error, notice, run } = useCrmAction();
  const [draft, setDraft] = useState<typeof EMPTY_CONNECTOR | null>(null);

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
    <section className="crm-card" style={CARD} aria-label="Outbound MCP connectors">
      <PanelHeading icon={<Plug size={16} aria-hidden="true" />} title="Outbound MCP Connectors">
        <button type="button" className="crm-btn crm-btn-sm" aria-expanded={draft !== null} disabled={busy !== null} onClick={() => setDraft(draft ? null : EMPTY_CONNECTOR)}>
          {draft ? 'Cancel' : <><Plus size={13} aria-hidden="true" /> Register MCP Connector</>}
        </button>
      </PanelHeading>
      <PanelStatus loading={!connectors} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />

      {draft && (
        <form onSubmit={(e) => void register(e)} className="crm-form-panel" aria-label="Register MCP connector">
          <div className="crm-form-grid">
            <Field label="Slug" htmlFor="mcp-conn-slug">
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
            <Field label="Credential reference (optional)" htmlFor="mcp-conn-cred">
              <input
                id="mcp-conn-cred"
                className="crm-input crm-mono"
                autoComplete="off"
                placeholder="connect:profile/binding"
                value={draft.credentialRef}
                onChange={(e) => setDraft({ ...draft, credentialRef: e.target.value })}
              />
            </Field>
          </div>
          <div className="crm-form-footer">
            <span className="crm-dim">Enter a reference such as connect:profile/binding or env:NAME, never the key itself.</span>
            <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy !== null}>
              {busy === 'register' ? 'Registering...' : 'Register connector'}
            </button>
          </div>
        </form>
      )}

      {connectors?.length === 0 && <p className="crm-muted" style={{ margin: 0 }}>No MCP connectors registered.</p>}
      {connectors && connectors.length > 0 && (
        <ul style={LIST}>
          {connectors.map((c) => (
            <li key={c.slug} style={ROW}>
              <div style={SPREAD_ROW}>
                <strong style={{ minWidth: 0, fontSize: '0.875rem' }}>{c.name}</strong>
                <span className={`crm-pill ${c.allowInPlaybooks ? 'crm-pill-ok' : ''}`}>
                  {c.allowInPlaybooks ? 'Allowed in Playbooks' : 'Not allowed in Playbooks'}
                </span>
              </div>
              <div className="crm-dim crm-mono">{c.endpoint}</div>
              <div style={WRAP_ROW}>
                {c.transport && <span className="crm-pill">{c.transport}</span>}
                <span className="crm-pill crm-mono" style={WRAP_PILL}>
                  {/* A stored value that is not a reference could be a raw key, so it is never shown. */}
                  {!c.credentialRef ? 'No credential' : SECRET_REF_RE.test(c.credentialRef) ? c.credentialRef : 'Credential hidden'}
                </span>
                <span className="crm-pill crm-num">{c.toolCount === null ? 'Tools not discovered' : `${c.toolCount} tool${c.toolCount === 1 ? '' : 's'}`}</span>
              </div>
              <div style={WRAP_ROW}>
                <button type="button" className="crm-btn crm-btn-sm" aria-label={`Discover tools for ${c.name}`} disabled={busy !== null} onClick={() => void discover(c)}>
                  <Search size={12} aria-hidden="true" /> {busy === `discover:${c.slug}` ? 'Discovering...' : 'Discover Tools'}
                </button>
                <ConfirmButton label="Remove" subject={c.name} disabled={busy !== null} onConfirm={() => void remove(c)} />
              </div>
            </li>
          ))}
        </ul>
      )}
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

function DeletedItemsSection({ initialJson, deferLoad }: { initialJson?: JsonObject | null; deferLoad?: boolean }) {
  const { data: items, loadError, reload } = useCrmLoad('deleted-items', parseDeletedItems, {
    initialJson,
    defer: deferLoad,
  });
  const { busy, error, notice, run } = useCrmAction();

  const restore = (item: DeletedItem) =>
    run(`${item.objectSlug}:${item.id}`, async () => {
      await crmRequest(`objects/${encodeURIComponent(item.objectSlug)}/records/${encodeURIComponent(item.id)}/restore`, 'POST');
      await reload();
      return `Restored ${item.title}.`;
    });

  return (
    <section className="crm-card" style={CARD} aria-label="Deleted items">
      <PanelHeading icon={<Trash2 size={16} aria-hidden="true" />} title="Deleted Items" />
      <PanelStatus loading={!items} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {items?.length === 0 && <p className="crm-muted" style={{ margin: 0 }}>Nothing has been deleted.</p>}
      {items && items.length > 0 && (
        <ul style={LIST}>
          {items.map((item) => {
            const key = `${item.objectSlug}:${item.id}`;
            return (
              <li key={key} style={{ ...ROW, ...SPREAD_ROW }}>
                <div style={{ ...WRAP_ROW, flex: '1 1 12rem' }}>
                  <span className="crm-pill">{formatHumanLabel(item.objectSlug)}</span>
                  <strong style={{ minWidth: 0, fontSize: '0.875rem' }}>{item.title}</strong>
                  <span className="crm-dim" title={item.deletedAt || undefined}>{formatDeletedAge(item.deletedAt)}</span>
                </div>
                <button type="button" className="crm-btn crm-btn-sm" aria-label={`Restore ${item.title}`} disabled={busy !== null} onClick={() => void restore(item)}>
                  <RotateCcw size={12} aria-hidden="true" /> {busy === key ? 'Restoring...' : 'Restore'}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
