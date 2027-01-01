'use client';

import { Disclosure, Checkbox, Switch } from '@archwayai/ui/ui';
import { useSettingsReview } from './SettingsReview';
import {Button, Card, CardContent, CardHeader, CardTitle, CardDescription, DataTable, SidePanel} from '@archwayai/ui/ui';
import {PageActions} from '@archwayai/ui/frame';
import {SettingsName} from './SettingsRows';
import {SettingsPanel} from './Settings';
import {useDraftNavigation} from '@/lib/draft-navigation';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Blocks,
  Building2,
  Check,
  Chrome,
  Compass,
  Copy,
  ExternalLink,
  Play,
  Plus,
  RefreshCw,
  Shield,
  X,
} from 'lucide-react';
import type {
  ScimTokenCreate,
  SsoProviderUpsert,
  TeamUpsert,
  TerritoryRuleUpsert,
} from '@archwayai/crm-contracts';
import { asObject, asText, CrmRequestError, crmRequest, errorMessage, type JsonObject } from '@/components/RevenueAgentDrawer';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import {
  CARD,
  ConfirmButton,
  FORM_GRID,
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
  useCrmAction,
} from '@/components/KnowledgeSkillsPanel';
import { formatCurrencyCents, formatHumanLabel, formatRelativeTime } from '@/lib/format';

const TEAM_SLUG_RE = /^[a-z][a-z0-9_]{1,62}$/;
const SLUG_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const SECRET_REF_RE = /^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/;
const FINGERPRINT_RE = /^[a-fA-F0-9:]{32,128}$/;

type AdminTab = 'teams' | 'sso_scim' | 'catalog' | 'clipper';
type ScimScope = ScimTokenCreate['scopes'][number];

const ADMIN_TABS: ReadonlyArray<{ id: AdminTab; label: string }> = [
  { id: 'teams', label: 'Teams & Territories' },
  { id: 'sso_scim', label: 'SSO & SCIM 2.0' },
  { id: 'catalog', label: 'Connector Catalog' },
  { id: 'clipper', label: 'Browser Clipper' },
];

const SCIM_SCOPES: ReadonlyArray<{ id: ScimScope; label: string }> = [
  { id: 'users:read', label: 'Users · read' },
  { id: 'users:write', label: 'Users · write' },
  { id: 'groups:read', label: 'Groups · read' },
  { id: 'groups:write', label: 'Groups · write' },
];

const MEMBER_ROLE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'member', label: 'Member' },
  { value: 'lead', label: 'Lead' },
  { value: 'manager', label: 'Manager' },
];

const TERRITORY_OBJECT_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'company', label: 'Company' },
  { value: 'person', label: 'Person' },
  { value: 'deal', label: 'Deal' },
];

const SSO_PROTOCOL_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'saml', label: 'SAML 2.0', hint: 'XML assertions & SHA-256 fingerprint' },
  { value: 'oidc', label: 'OpenID Connect', hint: 'OAuth 2.0 / OpenID Connect client' },
];

const SSO_ROLE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'rep', label: 'Rep' },
  { value: 'manager', label: 'Manager' },
  { value: 'admin', label: 'Admin' },
  { value: 'read_only', label: 'Read only' },
];

const CLIPPER_SURFACES = [
  {
    id: 'linkedin_person',
    title: 'LinkedIn Profile',
    badge: 'Person + Company',
    summary: 'Extracts full name, title, company, and profile URL with live duplicate lookup and Record 360 sidebar.',
  },
  {
    id: 'linkedin_company',
    title: 'LinkedIn Company',
    badge: 'Company',
    summary: 'Captures the account name and LinkedIn URL. Add the domain and industry before you save.',
  },
  {
    id: 'gmail_thread',
    title: 'Gmail Thread',
    badge: 'Contact + Note',
    summary: 'Reads active sender/recipient context and logs highlighted notes straight to the matched company or deal.',
  },
  {
    id: 'webpage',
    title: 'Any Webpage',
    badge: 'Universal Clip',
    summary: 'Clips the page title and address. The company domain is stored only when you choose it.',
  },
] as const;

export interface TeamItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  manager_actor_id: string;
  parent_team_id: string | null;
  members: Array<{ user_id: string; member_role: 'member' | 'lead' | 'manager' }>;
  created_at: string;
}

export interface TerritoryRuleItem {
  id: string;
  slug: string;
  name: string;
  priority: number;
  enabled: boolean;
  object_slug: 'company' | 'person' | 'deal';
  conditions: TerritoryRuleUpsert['conditions'];
  assign_team_id: string | null;
  assign_owner_id: string | null;
  round_robin_actors: string[];
  round_robin_cursor: number;
  updated_at: string;
}

export interface TerritoryEvalSummary {
  matched_rule: { name: string; slug: string; priority: number } | null;
  assign_team_id: string | null;
  assign_owner_id: string | null;
  next_round_robin_cursor: number | null;
}

export interface SsoProviderItem {
  id: string;
  slug: string;
  protocol: 'saml' | 'oidc';
  display_name: string;
  issuer_url: string;
  sso_url: string;
  client_id: string;
  client_credential_ref: string;
  certificate_fingerprint_sha256: string;
  domains: string[];
  default_role: 'admin' | 'manager' | 'rep' | 'read_only';
  jit_provisioning: boolean;
  enabled: boolean;
  updated_at: string;
}

export interface ScimTokenItem {
  id: string;
  label: string;
  token_prefix: string;
  scopes: string[];
  active: boolean;
  last_used_at: string | null;
  created_at: string;
}

export interface ScimUserItem {
  id: string;
  user_name: string;
  display_name: string;
  email: string;
  role: string;
  active: boolean | null;
  group_count: number | null;
  updated_at: string;
}

export interface ConnectorCatalogItem {
  slug: string;
  name: string;
  category: string;
  transport: string;
  auth_kind: string;
  description: string;
  default_endpoint: string;
  docs_url: string;
  sample_events: string[];
  setup_steps: string[];
}

export interface EnterpriseAdminInitialData {
  teams?: JsonObject | null;
  territories?: JsonObject | null;
  sso?: JsonObject | null;
  scim_tokens?: JsonObject | null;
  scim_users?: JsonObject | null;
  catalog?: JsonObject | null;
}

export interface EnterpriseAdminPanelProps {
  routing?: boolean;
  page?: AdminTab;
  apiBaseUrl?: string;
  initialData?: EnterpriseAdminInitialData | null;
  deferLoad?: boolean;
}

function splitCsv(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : [];
}

export const routingFilters = ({conditions:c}:TerritoryRuleItem) => [
    c.industries?.length && 'Industry ' + c.industries.join(', '),
    c.domains_suffix?.length && 'Website ends in ' + c.domains_suffix.join(', '),
    c.min_arr_cents != null && 'Yearly revenue at least ' + formatCurrencyCents(c.min_arr_cents),
    c.min_amount_cents != null && 'Amount at least ' + formatCurrencyCents(c.min_amount_cents),
    c.max_amount_cents != null && 'Amount up to ' + formatCurrencyCents(c.max_amount_cents),
    ...(c.currencies ?? []).map(code => code.toUpperCase()),
    ...(c.regions ?? []).map(region => /^(emea|apac|latam|na|uk|usa?)$/i.test(region) ? region.toUpperCase() : formatHumanLabel(region)),
    ...(c.lifecycle_stages ?? []).map(stage => formatHumanLabel(stage)),
  ].filter(Boolean).join(' · ') || 'Anything';

export function accountLabel(id: string, users: ScimUserItem[]) {
  return users.find(user => user.id === id)?.display_name || 'Unknown account (' + id + ')';
}

export async function saveCurrentTeam(editingTeam: TeamItem | null, payload: TeamUpsert, request = crmRequest) {
  const latest = parseTeams(await request('admin/teams')).find(team=>team.slug===payload.slug) ?? null;
  if(JSON.stringify(latest)!==JSON.stringify(editingTeam)) throw new Error('Team changed. Reopen it before saving.');
  await request('admin/teams', 'POST', payload as unknown as JsonObject);
}

export async function saveSignIn(payload: SsoProviderUpsert, confirm: (question: string) => Promise<boolean>, request = crmRequest) {
  const { display_name: displayName, slug, domains } = payload;
  const approved = await confirm([
    'Review company sign-in?',
    displayName + ' (' + slug + ') · ' + (payload.protocol === 'oidc' ? 'OpenID Connect' : 'SAML'),
    'Default role · ' + formatHumanLabel(payload.default_role),
    'Verified domains · ' + (domains.join(', ') || 'None specified'),
    'Issuer · ' + payload.issuer_url,
    'Sign-in address · ' + payload.sso_url,
    payload.jit_provisioning ? 'Add people at first sign-in' : 'Only existing people can sign in',
    payload.enabled ? 'Enabled' : 'Disabled',
  ].join('\n'));
  if (!approved) return false;
  await request('admin/sso', 'POST', payload as unknown as JsonObject);
  return true;
}

function parseTeams(json: JsonObject): TeamItem[] {
  return asRows(json.teams)
    .map((row) => ({
      id: asId(row.id),
      slug: asText(row.slug),
      name: asText(row.name) || asText(row.slug),
      description: asText(row.description),
      manager_actor_id: asText(row.manager_actor_id),
      parent_team_id: asText(row.parent_team_id) || null,
      members: asRows(row.members)
        .map((m) => {
          const role = asText(m.member_role);
          const safeRole: 'member' | 'lead' | 'manager' =
            role === 'manager' || role === 'lead' ? role : 'member';
          return { user_id: asText(m.user_id), member_role: safeRole };
        })
        .filter((m) => m.user_id),
      created_at: asText(row.created_at),
    }))
    .filter((t) => t.slug);
}

function parseTerritories(json: JsonObject): TerritoryRuleItem[] {
  return asRows(json.rules, json.territories)
    .map((row) => {
      const cond = asObject(row.conditions);
      const objSlug = asText(row.object_slug);
      const safeObj: 'company' | 'person' | 'deal' =
        objSlug === 'person' || objSlug === 'deal' ? objSlug : 'company';
      return {
        id: asId(row.id),
        slug: asText(row.slug),
        name: asText(row.name) || asText(row.slug),
        priority: Number(row.priority ?? 100) || 100,
        enabled: row.enabled !== false,
        object_slug: safeObj,
        conditions: cond,
        assign_team_id: asText(row.assign_team_id) || null,
        assign_owner_id: asText(row.assign_owner_id) || null,
        round_robin_actors: asStringList(row.round_robin_actors),
        round_robin_cursor: Number(row.round_robin_cursor ?? 0) || 0,
        updated_at: asText(row.updated_at),
      };
    })
    .filter((r) => r.slug)
    .sort((a, b) => a.priority - b.priority || a.slug.localeCompare(b.slug));
}

function parseSsoProviders(json: JsonObject): SsoProviderItem[] {
  return asRows(json.providers)
    .map((row) => {
      const proto: 'saml' | 'oidc' = asText(row.protocol) === 'oidc' ? 'oidc' : 'saml';
      const rawRole = asText(row.default_role);
      const safeRole: SsoProviderItem['default_role'] =
        rawRole === 'admin' || rawRole === 'manager' || rawRole === 'read_only' ? rawRole : 'rep';
      const cred = asText(row.client_credential_ref);
      return {
        id: asId(row.id),
        slug: asText(row.slug),
        protocol: proto,
        display_name: asText(row.display_name) || asText(row.slug),
        issuer_url: asText(row.issuer_url),
        sso_url: asText(row.sso_url),
        client_id: asText(row.client_id),
        client_credential_ref: cred && SECRET_REF_RE.test(cred) ? cred : '',
        certificate_fingerprint_sha256: asText(row.certificate_fingerprint_sha256),
        domains: asStringList(row.domains),
        default_role: safeRole,
        jit_provisioning: row.jit_provisioning !== false,
        enabled: row.enabled === true,
        updated_at: asText(row.updated_at),
      };
    })
    .filter((p) => p.slug);
}

function parseScimTokens(json: JsonObject): ScimTokenItem[] {
  return asRows(json.tokens)
    .map((row) => ({
      id: asId(row.id),
      label: asText(row.label) || 'SCIM Token',
      token_prefix: asText(row.token_prefix),
      scopes: asStringList(row.scopes),
      active: row.active !== false,
      last_used_at: asText(row.last_used_at) || null,
      created_at: asText(row.created_at),
    }))
    .filter((t) => t.id);
}

function parseScimUsers(json: JsonObject): ScimUserItem[] {
  return asRows(json.Resources, json.users)
    .map((row) => {
      const emails = asRows(row.emails);
      const roles = asRows(row.roles);
      const groups = asRows(row.groups);
      const meta = asObject(row.meta);
      return {
        id: asId(row.id),
        user_name: asText(row.userName, row.user_name),
        display_name: asText(row.displayName, row.display_name, row.userName) || 'Unknown account (' + asId(row.id) + ')',
        email: asText(emails[0]?.value, row.email, row.userName),
        role: asText(roles[0]?.value, row.role),
        active: typeof row.active === 'boolean' ? row.active : null,
        group_count: Array.isArray(row.groups) ? groups.length : Array.isArray(row.team_ids) ? asStringList(row.team_ids).length : null,
        updated_at: asText(meta.lastModified, row.updated_at, meta.created),
      };
    })
    .filter((u) => u.id || u.user_name);
}

function parseCatalog(json: JsonObject): ConnectorCatalogItem[] {
  return asRows(json.connectors)
    .map((row) => ({
      slug: asText(row.slug),
      name: asText(row.name) || asText(row.slug),
      category: asText(row.category),
      transport: asText(row.transport),
      auth_kind: asText(row.auth_kind),
      description: asText(row.description),
      default_endpoint: asText(row.default_endpoint),
      docs_url: asText(row.docs_url),
      sample_events: asStringList(row.sample_events),
      setup_steps: asStringList(row.setup_steps),
    }))
    .filter((c) => c.slug);
}

/** SCIM 2.0 RFC 7644 responses omit `{ ok: true }`, so fetch directly instead of `crmRequest`. */
async function fetchScimUsersJson(): Promise<JsonObject> {
  const res = await fetch('/api/crm/scim/v2/Users').catch(() => null);
  if (!res) throw new Error('Could not reach the server. Check your connection and try again.');
  const json = asObject(await res.json().catch(() => null));
  if (!res.ok) {
    throw new Error(
      asText(json.detail, asObject(json.error).message) || `Failed to load SCIM users (${res.status}).`,
    );
  }
  return json;
}

export async function accountNames() {
  const users = parseScimUsers(await fetchScimUsersJson());
  return new Map(users.map(user => [user.id, user.display_name]));
}

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function transportTone(transport: string): string {
  if (transport === 'mcp' || transport === 'slack_app') return 'crm-pill-agent';
  if (transport === 'webhook') return 'crm-pill-ok';
  return '';
}

export function EnterpriseAdminPanel({
  routing = false,
  page,
  apiBaseUrl = 'http://127.0.0.1:4201',
  initialData = null,
  deferLoad = true,
}: EnterpriseAdminPanelProps = {}) {
  const cleanApiBase = apiBaseUrl.replace(/\/+$/, '');
  const [activeTab, setActiveTab] = useState<AdminTab>(page ?? 'teams');

  const [teams, setTeams] = useState<TeamItem[]>(() => (initialData?.teams ? parseTeams(initialData.teams) : []));
  const [territories, setTerritories] = useState<TerritoryRuleItem[]>(() =>
    initialData?.territories ? parseTerritories(initialData.territories) : [],
  );
  const [teamsLoaded, setTeamsLoaded] = useState<boolean>(
    () => Boolean(initialData?.teams || initialData?.territories),
  );

  const [ssoProviders, setSsoProviders] = useState<SsoProviderItem[]>(() =>
    initialData?.sso ? parseSsoProviders(initialData.sso) : [],
  );
  const [scimTokens, setScimTokens] = useState<ScimTokenItem[]>(() =>
    initialData?.scim_tokens ? parseScimTokens(initialData.scim_tokens) : [],
  );
  const [scimUsers, setScimUsers] = useState<ScimUserItem[]>(() =>
    initialData?.scim_users ? parseScimUsers(initialData.scim_users) : [],
  );
  const [known, setKnown] = useState({
    providers: !!initialData?.sso, keys: !!initialData?.scim_tokens, users: !!initialData?.scim_users,
  });
  const [ssoLoaded, setSsoLoaded] = useState<boolean>(
    () => Boolean(initialData?.sso || initialData?.scim_tokens || initialData?.scim_users),
  );

  const [catalog, setCatalog] = useState<ConnectorCatalogItem[]>(() =>
    initialData?.catalog ? parseCatalog(initialData.catalog) : [],
  );
  const [catalogLoaded, setCatalogLoaded] = useState<boolean>(() => Boolean(initialData?.catalog));

  const [loadingTab, setLoadingTab] = useState<AdminTab | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Team creation state
  const { review, dialog } = useSettingsReview();
  const [editingTeam,setEditingTeam] = useState<TeamItem|null>(null);
  const [creating,setCreating] = useState(false);
  const [teamDraft, setTeamDraft] = useState({
    slug: '',
    name: '',
    description: '',
    manager_actor_id: '',
    members: [] as Array<{ user_id: string; member_role: 'member' | 'lead' | 'manager' }>,
  });
  const teamOptions = useRef<HTMLDetailsElement>(null);
  const routingOptions = useRef<HTMLDetailsElement>(null);
  const [showSignIn, setShowSignIn] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const identityOptions = useRef<HTMLDetailsElement>(null);
  const teamSlug = teamDraft.slug.trim() || teamDraft.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0,63);
  const [memberMissing, setMemberMissing] = useState(false);
  const [memberInput, setMemberInput] = useState({ user_id: '', member_role: 'member' as 'member' | 'lead' | 'manager' });

  // Territory rule creation state
  const [creatingRule, setCreatingRule] = useState(false);
  const [ruleDraft, setRuleDraft] = useState({
    slug: '',
    name: '',
    priority: 50,
    enabled: true,
    object_slug: 'company' as 'company' | 'person' | 'deal',
    industries: '',
    domains_suffix: '',
    min_arr_dollars: '',
    assign_team_id: '',
    assign_owner_id: '',
    round_robin_actors: '',
  });

  const initialRule = useRef(ruleDraft);
  const [sample, setSample] = useState<{industry:string; domain:string; revenue:string} | null>(null);
  const industries = splitCsv(ruleDraft.industries);
  const suffixes = splitCsv(ruleDraft.domains_suffix);
  const matchesDraft = sample &&
    (!industries.length || industries.some(value => sample.industry.toLowerCase().includes(value.toLowerCase()))) &&
    (!suffixes.length || suffixes.some(value => sample.domain.trim().toLowerCase().endsWith(value.toLowerCase()))) &&
    (!ruleDraft.min_arr_dollars.trim() || (sample.revenue !== '' && Number(sample.revenue) >= Number(ruleDraft.min_arr_dollars)));
  // Territory dry-run simulator state
  const [routeDetails, setRouteDetails] = useState<TerritoryRuleItem | null>(null);
  const [sampleOptions, setSampleOptions] = useState(false);
  const [editingAmount, setEditingAmount] = useState(false);
  const [simDraft, setSimDraft] = useState({
    object_slug: 'company' as 'company' | 'person' | 'deal',
    industry: '',
    domain: '',
    arr_dollars: '',
    region: '',
    currency: 'USD',
  });
  const [simResult, setSimResult] = useState<TerritoryEvalSummary | null>(null);

  // SSO creation state
  const [ssoDraft, setSsoDraft] = useState({
    slug: '',
    protocol: 'saml' as 'saml' | 'oidc',
    display_name: '',
    issuer_url: '',
    sso_url: '',
    client_id: '',
    client_credential_ref: '',
    certificate_fingerprint_sha256: '',
    domains: '',
    default_role: 'rep' as 'admin' | 'manager' | 'rep' | 'read_only',
    jit_provisioning: true,
    enabled: true,
  });

  // SCIM token creation + one-time reveal state
  const [scimLabel, setScimLabel] = useState('');
  const [scimScopes, setScimScopes] = useState<ScimScope[]>(['users:write', 'groups:write']);
  const [mintedToken, setMintedToken] = useState<{ label: string; raw_token: string } | null>(null);

  const { busy, error, notice, run } = useCrmAction();
  const loadSeq = useRef(0);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      setCopiedKey(null);
    }
  };

  const loadTeamsAndTerritories = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoadingTab('teams');
    setLoadError(null);
    try {
      const [teamsJson, rulesJson, users] = await Promise.all([
        crmRequest('admin/teams'),
        crmRequest('admin/territories'),
        fetchScimUsersJson().catch(()=>null),
      ]);
      if (seq !== loadSeq.current) return;
      if (users) setScimUsers(parseScimUsers(users));
      setTeams(parseTeams(teamsJson));
      setTerritories(parseTerritories(rulesJson));
      setTeamsLoaded(true);
    } catch (err) {
      if (seq === loadSeq.current) setLoadError(errorMessage(err));
    } finally {
      if (seq === loadSeq.current) setLoadingTab((cur) => (cur === 'teams' ? null : cur));
    }
  }, []);

  const loadSsoAndScim = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoadingTab('sso_scim');
    setKnown({ providers:false, keys:false, users:false });
    setLoadError(null);
    try {
      const warnings: string[] = [];
      const [ssoJson, tokensJson, usersJson] = await Promise.all([
        crmRequest('admin/sso'),
        crmRequest('admin/scim/tokens').catch((err) => {
          warnings.push(`SCIM tokens: ${errorMessage(err)}`);
          return null;
        }),
        fetchScimUsersJson().catch((err) => {
          warnings.push(`SCIM users: ${errorMessage(err)}`);
          return null;
        }),
      ]);
      if (seq !== loadSeq.current) return;
      setSsoProviders(parseSsoProviders(ssoJson));
      setKnown({ providers:true, keys:!!tokensJson, users:!!usersJson });
      setScimTokens(tokensJson ? parseScimTokens(tokensJson) : []);
      setScimUsers(usersJson ? parseScimUsers(usersJson) : []);
      setSsoLoaded(true);
      if (warnings.length > 0) setLoadError(warnings.join(' · '));
    } catch (err) {
      if (seq === loadSeq.current) setLoadError(errorMessage(err));
    } finally {
      if (seq === loadSeq.current) setLoadingTab((cur) => (cur === 'sso_scim' ? null : cur));
    }
  }, []);

  const loadCatalog = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoadingTab('catalog');
    setLoadError(null);
    try {
      const json = await crmRequest('connectors/catalog');
      if (seq !== loadSeq.current) return;
      setCatalog(parseCatalog(json));
      setCatalogLoaded(true);
    } catch (err) {
      if (seq === loadSeq.current) setLoadError(errorMessage(err));
    } finally {
      if (seq === loadSeq.current) setLoadingTab((cur) => (cur === 'catalog' ? null : cur));
    }
  }, []);

  const initialKey = initialData ? stableInitialJsonKey('enterprise/admin', initialData) : null;
  const initialDataRef = useRef(initialData);
  initialDataRef.current = initialData;
  const appliedInitialKey = useRef<string | null>(initialKey);

  useEffect(() => {
    if (initialKey === null) {
      appliedInitialKey.current = null;
      return;
    }
    if (appliedInitialKey.current === initialKey || !initialDataRef.current) return;
    appliedInitialKey.current = initialKey;
    const data = initialDataRef.current;
    if (data.teams) {
      setTeams(parseTeams(data.teams));
      setTeamsLoaded(true);
    }
    if (data.territories) {
      setTerritories(parseTerritories(data.territories));
      setTeamsLoaded(true);
    }
    if (data.sso) {
      setKnown(prev => ({ ...prev, providers:true }));
      setSsoProviders(parseSsoProviders(data.sso));
      setSsoLoaded(true);
    }
    if (data.scim_tokens) {
      setKnown(prev => ({ ...prev, keys:true }));
      setScimTokens(parseScimTokens(data.scim_tokens));
      setSsoLoaded(true);
    }
    if (data.scim_users) {
      setKnown(prev => ({ ...prev, users:true }));
      setScimUsers(parseScimUsers(data.scim_users));
      setSsoLoaded(true);
    }
    if (data.catalog) {
      setCatalog(parseCatalog(data.catalog));
      setCatalogLoaded(true);
    }
  }, [initialKey]);

  useEffect(() => {
    if (page === 'sso_scim' || page === 'catalog' || page === 'clipper') return;
    if (deferLoad || teamsLoaded) return;
    void loadTeamsAndTerritories();
  }, [deferLoad, teamsLoaded, loadTeamsAndTerritories]);

  useEffect(()=>{
    if(page==='sso_scim') void loadSsoAndScim();
    if(page==='catalog') void loadCatalog();
  },[page,loadSsoAndScim,loadCatalog]);

  const initialDrafts = useRef(JSON.stringify([teamDraft,memberInput,ruleDraft,ssoDraft,scimLabel,scimScopes]));
  useDraftNavigation(initialDrafts.current!==JSON.stringify([teamDraft,memberInput,ruleDraft,ssoDraft,scimLabel,scimScopes]));

  const selectTab = (next: AdminTab) => {
    setActiveTab(next);
    setLoadError(null);
    if (next === 'teams' && !teamsLoaded) void loadTeamsAndTerritories();
    if (next === 'sso_scim' && !ssoLoaded) void loadSsoAndScim();
    if (next === 'catalog' && !catalogLoaded) void loadCatalog();
  };

  const refreshActiveTab = () => {
    if (activeTab === 'teams') void loadTeamsAndTerritories();
    else if (activeTab === 'sso_scim') void loadSsoAndScim();
    else if (activeTab === 'catalog') void loadCatalog();
  };

  // --- Teams & Territories mutations ---

  const memberAccount = (
    <Field label="Member account number" htmlFor="ea-member-account">
      <input id="ea-member-account" className="crm-input" value={memberInput.user_id}
        onChange={event => {
          setMemberMissing(false);
          setMemberInput({...memberInput, user_id: event.target.value});
        }} />
    </Field>
  );

  const addDraftMember = () => {
    const uid = memberInput.user_id.trim();
    setMemberMissing(!uid);
    if (!uid) return;
    setTeamDraft((prev) => ({
      ...prev,
      members: [
        ...prev.members.filter((m) => m.user_id !== uid),
        { user_id: uid, member_role: memberInput.member_role },
      ],
    }));
    setMemberInput({ user_id: '', member_role: 'member' });
  };

  const createTeam = (e: FormEvent) => {
    e.preventDefault();
    void run('create_team', async () => {
      const slug = teamSlug;
      const name = teamDraft.name.trim();
      if (!editingTeam && teams.some(t => t.slug === slug)) {
        if (teamOptions.current) teamOptions.current.open = true;
        throw new Error('A team with that short name already exists. Change it in More.');
      }
      if (!TEAM_SLUG_RE.test(slug)) {
        if (teamOptions.current) teamOptions.current.open = true;
        throw new Error('In More, enter a short name of 2–63 lowercase letters, numbers and underscores, starting with a letter.');
      }
      if (!name) throw new Error('Team name is required.');
      const pendingMember = memberInput.user_id.trim();
      const members = pendingMember
        ? [
            ...teamDraft.members.filter((m) => m.user_id !== pendingMember),
            { user_id: pendingMember, member_role: memberInput.member_role },
          ]
        : teamDraft.members;

      const payload: TeamUpsert = {
        slug,
        name,
        description: teamDraft.description.trim() || null,
        manager_actor_id: teamDraft.manager_actor_id.trim() || null,
        members,
        parent_team_id: editingTeam?.parent_team_id ?? null,
      };
      if (!await review('Save team')([
        'Save ' + name + '?',
        'Team lead · ' + (payload.manager_actor_id ? personName(payload.manager_actor_id) : 'Not assigned'),
        ...members.map(member => personName(member.user_id) + ' · ' + formatHumanLabel(member.member_role)),
        ...editingTeam?.members.filter(old=>!members.some(m=>m.user_id===old.user_id)).map(m=>'Remove '+personName(m.user_id)) ?? [],
        'Review routing under Who gets new leads.',
      ].join('\n'))) return 'Team not saved.';
      await saveCurrentTeam(editingTeam, payload);
      setCreating(false);setEditingTeam(null);
      setTeamDraft({ slug: '', name: '', description: '', manager_actor_id: '', members: [] });
      setMemberInput({ user_id: '', member_role: 'member' });
      await loadTeamsAndTerritories();
      return `Saved sales team "${name}".`;
    });
  };

  const deleteTeam = (team: TeamItem) =>
    void run(`delete_team:${team.slug}`, async () => {
      await crmRequest(`admin/teams/${encodeURIComponent(team.slug)}`, 'DELETE');
      setTeams((prev) => prev.filter((t) => t.slug !== team.slug));
      setCreating(false);
      setEditingTeam(null);
      setTeamDraft({slug:'', name:'', description:'', manager_actor_id:'', members:[]});
      setMemberInput({user_id:'', member_role:'member'});
      return `Deleted team "${team.name}".`;
    });

  const ruleSlug = ruleDraft.slug.trim() || ruleDraft.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0,63);
  const createTerritory = (e: FormEvent) => {
    e.preventDefault();
    const owner = ruleDraft.assign_owner_id.trim();
    const people = owner ? [owner] : splitCsv(ruleDraft.round_robin_actors);
    const names = people.map(personName);
    const destinations = [
      names.length ? (owner ? names[0] : 'each in turn · ' + names.join(', ')) : '',
      ruleDraft.assign_team_id ? 'Team · ' + teamNameById(ruleDraft.assign_team_id) : '',
    ].filter(Boolean);
    const assignment = destinations.length
      ? 'Matching records are assigned automatically to ' + destinations.join('. ')
      : 'No owner or team is assigned';
    void run('create_territory', async () => {
      const slug = ruleSlug;
      const name = ruleDraft.name.trim();
      if (!SLUG_RE.test(slug)) {
        if (routingOptions.current) routingOptions.current.open = true;
        throw new Error('Enter a short name in More. Use 2–63 letters, numbers, hyphens or underscores, starting with a lowercase letter.');
      }
      const existing = territories.find(rule => rule.slug === slug);
      if (existing) {
        if (routingOptions.current) routingOptions.current.open = true;
        throw new Error(`${existing.name} already uses the short name “${slug}”. Choose another short name.`);
      }
      if (!name) throw new Error('Territory rule name is required.');
      const priority = Math.round(Number(ruleDraft.priority));
      if (!Number.isInteger(priority) || priority < 1 || priority > 10000) {
        throw new Error('Priority must be an integer between 1 and 10000 (lower number runs first).');
      }

      const industries = splitCsv(ruleDraft.industries);
      const rawSuffixes = splitCsv(ruleDraft.domains_suffix);
      const shortSuffix = rawSuffixes.find((d) => d.length < 2);
      if (shortSuffix) {
        if (routingOptions.current) routingOptions.current.open = true;
        throw new Error(`Domain suffix "${shortSuffix}" must be at least 2 characters (for example, .co.uk or .de).`);
      }
      const domainsSuffix = rawSuffixes;
      const arrDollars = ruleDraft.min_arr_dollars.trim() ? Number(ruleDraft.min_arr_dollars) : null;
      if (arrDollars !== null && (!Number.isFinite(arrDollars) || arrDollars < 0)) {
        if (routingOptions.current) routingOptions.current.open = true;
        throw new Error('Minimum ARR must be a non-negative dollar amount.');
      }
      const conditions: TerritoryRuleUpsert['conditions'] = {
        ...(industries.length > 0 ? { industries } : {}),
        ...(domainsSuffix.length > 0 ? { domains_suffix: domainsSuffix } : {}),
        ...(arrDollars !== null ? { min_arr_cents: Math.round(arrDollars * 100) } : {}),
      };

      const payload: TerritoryRuleUpsert = {
        slug,
        name,
        priority,
        enabled: ruleDraft.enabled,
        object_slug: ruleDraft.object_slug,
        conditions,
        assign_team_id: ruleDraft.assign_team_id || null,
        assign_owner_id: ruleDraft.assign_owner_id.trim() || null,
        round_robin_actors: splitCsv(ruleDraft.round_robin_actors),
      };
      if (!await review('Save rule')([
        (ruleDraft.enabled ? 'Turn on ' : 'Save disabled rule ') + name + '?',
        'Matching ' + formatHumanLabel(ruleDraft.object_slug) + ' records. ' + assignment + '.',
        'Priority · ' + priority,
        'Industry · ' + (industries.join(', ') || 'Any'),
        'Domain suffix · ' + (domainsSuffix.join(', ') || 'Any'),
        'Minimum yearly revenue · ' + (arrDollars === null ? 'Any' : '$' + arrDollars.toLocaleString('en-US')),
      ].join('\n'))) return 'Rule not saved.';
      try {
        await crmRequest('admin/territories?create_only=true', 'POST', payload as unknown as JsonObject);
      } catch (err) {
        if (err instanceof CrmRequestError && err.status === 409 && routingOptions.current) routingOptions.current.open = true;
        throw err;
      }
      setCreatingRule(false);
      setRuleDraft({
        slug: '',
        name: '',
        priority: 50,
        enabled: true,
        object_slug: 'company',
        industries: '',
        domains_suffix: '',
        min_arr_dollars: '',
        assign_team_id: '',
        assign_owner_id: '',
        round_robin_actors: '',
      });
      await loadTeamsAndTerritories();
      return `Saved territory rule "${name}".`;
    });
  };

  const deleteTerritory = (rule: TerritoryRuleItem) =>
    void run(`delete_rule:${rule.slug}`, async () => {
      await crmRequest(`admin/territories/${encodeURIComponent(rule.slug)}`, 'DELETE');
      setTerritories((prev) => prev.filter((r) => r.slug !== rule.slug));
      return `Deleted territory rule "${rule.name}".`;
    });

  const runTerritorySimulator = (e: FormEvent) => {
    e.preventDefault();
    setSimResult(null);
    void run('simulate_territory', async () => {
      const record: JsonObject = {};
      if (simDraft.industry.trim()) record.industry = simDraft.industry.trim();
      if (simDraft.domain.trim()) {
        const cleaned = simDraft.domain.trim().toLowerCase();
        record.domain = cleaned;
        record.domain_norm = cleaned;
      }
      if (simDraft.region.trim()) record.region = simDraft.region.trim();
      if (simDraft.currency.trim()) record.currency = simDraft.currency.trim().toUpperCase();
      if (simDraft.arr_dollars.trim()) {
        const val = Number(simDraft.arr_dollars);
        if (!Number.isFinite(val) || val < 0) throw new Error('ARR / Deal value must be a non-negative number.');
        const cents = Math.round(val * 100);
        record.arr_cents = cents;
        record.amount_cents = cents;
      }

      const json = await crmRequest('admin/territories/evaluate', 'POST', {
        object_slug: simDraft.object_slug,
        record,
        commit_cursor: false,
      });
      const ev = asObject(json.evaluation);
      const matchedRaw = ev.matched_rule ? asObject(ev.matched_rule) : null;
      const matched =
        matchedRaw && asText(matchedRaw.slug)
          ? {
              name: asText(matchedRaw.name) || asText(matchedRaw.slug),
              slug: asText(matchedRaw.slug),
              priority: Number(matchedRaw.priority ?? 100) || 100,
            }
          : null;
      const nextCursor =
        typeof ev.next_round_robin_cursor === 'number' ? ev.next_round_robin_cursor : null;
      setSimResult({
        matched_rule: matched,
        assign_team_id: asText(ev.assign_team_id) || null,
        assign_owner_id: asText(ev.assign_owner_id) || null,
        next_round_robin_cursor: nextCursor,
      });
      return '';
    });
  };

  // --- SSO & SCIM 2.0 mutations ---

  const createSsoProvider = (e: FormEvent) => {
    e.preventDefault();
    void run('create_sso', async () => {
      const slug = ssoDraft.slug.trim();
      const displayName = ssoDraft.display_name.trim();
      if (!SLUG_RE.test(slug)) {
        throw new Error('Provider slug must start with a lowercase letter and use letters, numbers, hyphens, or underscores.');
      }
      if (!displayName) throw new Error('Display name is required.');
      if (!isSafeHttpsUrl(ssoDraft.issuer_url.trim())) {
        throw new Error('Issuer URL must be a valid https:// URL without embedded credentials.');
      }
      if (!isSafeHttpsUrl(ssoDraft.sso_url.trim())) {
        throw new Error('SSO URL must be a valid https:// URL without embedded credentials.');
      }
      const credRef = ssoDraft.client_credential_ref.trim();
      if (credRef && !SECRET_REF_RE.test(credRef)) {
        if (identityOptions.current) identityOptions.current.open = true;
        throw new Error('Client credential reference must match env:NAME or connect:profile/binding.');
      }
      const fingerprint = ssoDraft.certificate_fingerprint_sha256.trim();
      if (fingerprint && !FINGERPRINT_RE.test(fingerprint)) {
        throw new Error('Certificate SHA-256 fingerprint must be 32–128 hex characters (colons allowed).');
      }
      const rawDomains = splitCsv(ssoDraft.domains).map((d) => d.replace(/^@+/, '').toLowerCase());
      const shortDomain = rawDomains.find((d) => d.length < 3);
      if (shortDomain) {
        throw new Error(`Verified domain "${shortDomain}" must be at least 3 characters (for example, acme.com).`);
      }
      const domains = rawDomains;

      const payload: SsoProviderUpsert = {
        slug,
        protocol: ssoDraft.protocol,
        display_name: displayName,
        issuer_url: ssoDraft.issuer_url.trim(),
        sso_url: ssoDraft.sso_url.trim(),
        client_id: ssoDraft.client_id.trim() || null,
        client_credential_ref: credRef || null,
        certificate_fingerprint_sha256: fingerprint || null,
        domains,
        default_role: ssoDraft.default_role,
        jit_provisioning: ssoDraft.jit_provisioning,
        enabled: ssoDraft.enabled,
      };
      if (!await saveSignIn(payload, review('Save sign-in'))) return 'Sign-in not saved.';
      setSsoDraft({
        slug: '',
        protocol: 'saml',
        display_name: '',
        issuer_url: '',
        sso_url: '',
        client_id: '',
        client_credential_ref: '',
        certificate_fingerprint_sha256: '',
        domains: '',
        default_role: 'rep',
        jit_provisioning: true,
        enabled: true,
      });
      await loadSsoAndScim();
      return `Saved ${payload.protocol.toUpperCase()} provider "${displayName}".`;
    });
  };

  const deleteSsoProvider = (provider: SsoProviderItem) =>
    void run(`delete_sso:${provider.slug}`, async () => {
      await crmRequest(`admin/sso/${encodeURIComponent(provider.slug)}`, 'DELETE');
      setSsoProviders((prev) => prev.filter((p) => p.slug !== provider.slug));
      return `Removed SSO provider "${provider.display_name}".`;
    });

  const toggleScimScope = (scope: ScimScope) => {
    setScimScopes((prev) =>
      prev.includes(scope) ? (prev.length > 1 ? prev.filter((s) => s !== scope) : prev) : [...prev, scope],
    );
  };

  const mintScimToken = (e: FormEvent) => {
    e.preventDefault();
    void run('mint_scim', async () => {
      const label = scimLabel.trim();
      if (!label) throw new Error('Enter a label for the SCIM token (for example, Okta Production).');
      const payload: ScimTokenCreate = { label, scopes: scimScopes };
      const json = await crmRequest('admin/scim/tokens', 'POST', payload as unknown as JsonObject);
      const rawToken = asText(json.raw_token);
      if (rawToken) setMintedToken({ label, raw_token: rawToken });
      setScimLabel('');
      await loadSsoAndScim();
      return rawToken ? '' : 'The key was created but no value was returned. Revoke it before creating another.';
    });
  };

  const revokeScimToken = (token: ScimTokenItem) =>
    void run(`revoke_scim:${token.id}`, async () => {
      await crmRequest(`admin/scim/tokens/${encodeURIComponent(token.id)}`, 'DELETE');
      setScimTokens((prev) => prev.map((t) => (t.id === token.id ? { ...t, active: false } : t)));
      return `Revoked SCIM token "${token.label}".`;
    });

  const teamLabel = (team: (typeof teams)[number]) =>
    teams.some(other => other.id !== team.id && other.name === team.name) ? team.name + ' · ' + team.slug : team.name;
  const teamAssignOptions = useMemo<readonly CrmSelectOption[]>(
    () => [
      { value: '', label: 'No team assignment' },
      ...teams.map((t) => ({ value: t.id, label: t.name, hint: t.slug })),
    ],
    [teams],
  );

  const teamNameById = (teamId: string | null): string => {
    if (!teamId) return 'Unassigned';
    const team = teams.find(t => t.id === teamId);
    return team ? teamLabel(team) : 'Unknown team (' + teamId + ')';
  };

  const personName = (id:string) => accountLabel(id, scimUsers);
  const destination = (rule:TerritoryRuleItem) => [
    rule.assign_team_id && teamNameById(rule.assign_team_id),
    rule.assign_owner_id ? personName(rule.assign_owner_id) :
      rule.round_robin_actors.length ? 'In turn · ' + rule.round_robin_actors.map(personName).join(', ') : '',
  ].filter(Boolean).join(' · ') || 'Not assigned';
  const toggleRule = (rule:TerritoryRuleItem) => {
    if (!window.confirm(rule.enabled ? 'Pause ' + rule.name + '? New leads will skip this rule.' :
      'Turn on ' + rule.name + '? Matching records are assigned automatically. Goes to ' + destination(rule))) return;
    void run('toggle_rule', async () => {
      const {slug,name,priority,object_slug,conditions,assign_team_id,assign_owner_id,round_robin_actors} = rule;
      await crmRequest('admin/territories','POST',{slug,name,priority,object_slug,conditions,assign_team_id,assign_owner_id,round_robin_actors,enabled:!rule.enabled});
      await loadTeamsAndTerritories();
      return rule.name + (rule.enabled ? ' paused.' : ' enabled.');
    });
  };
  const activeTabLoaded =
    activeTab === 'teams' ? teamsLoaded : activeTab === 'sso_scim' ? ssoLoaded : activeTab === 'catalog' ? catalogLoaded : true;

  return (
    <section className={routing ? 'crm-routing' : page === 'sso_scim' ? 'crm-identity' : page === 'teams' ? 'crm-teams' : 'crm-card'} style={routing || page === 'sso_scim' || page === 'teams' ? undefined : CARD} aria-label="Enterprise administration" aria-busy={loadingTab !== null}>
      {!routing && !page && <>
      <PanelHeading icon={<Building2 size={16} aria-hidden="true" />} title="Enterprise Admin & Connectors">
        {activeTab !== 'clipper' && (
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={loadingTab !== null || busy !== null}
            onClick={refreshActiveTab}
          >
            <RefreshCw size={12} aria-hidden="true" />{' '}
            {loadingTab === activeTab ? 'Loading...' : activeTabLoaded ? 'Refresh' : 'Load Data'}
          </button>
        )}
      </PanelHeading>

      <TabButtons
        label="Enterprise admin sections"
        options={ADMIN_TABS}
        value={activeTab}
        disabled={busy !== null}
        onChange={selectTab}
      />
      </>}

      <PanelStatus
        loading={loadingTab === activeTab}
        loadError={loadError}
        onReload={refreshActiveTab}
        error={error}
        notice={notice}
      />

      {dialog}
      {/* TAB 1: TEAMS & TERRITORIES */}
      {activeTab === 'teams' && (
        <div className="crm-section">
          {!routing && <>
          <div>
            <PageActions title="Roles"><a className="crm-btn" href="/catalog?tab=capture_rules&view=routing">New rule</a><Button variant={creating?'secondary':'ink'} disabled={creating || !teamsLoaded} onClick={()=>{setMemberMissing(false);setCreating(true);}}>New team</Button></PageActions>
            {creating && <SettingsPanel inlineActions stackActions title={editingTeam?"Edit team":"New team"} dirty={false} close={()=>{
              setCreating(false);setEditingTeam(null);
              setTeamDraft({slug:'',name:'',description:'',manager_actor_id:'',members:[]});
              setMemberInput({user_id:'',member_role:'member'});
            }} busy={!!busy} action="Save team" submit={createTeam} error={error}>
              <div className="crm-form-grid">
                <Field label="Name" htmlFor="ea-team-name">
                  <input
                    id="ea-team-name"
                    className="crm-input"
                    required
                    placeholder="Enterprise West"
                    value={teamDraft.name}
                    onChange={(e) => setTeamDraft((prev) => ({ ...prev, name: e.target.value }))}
                  />
                  {teams.filter(t => t.id !== editingTeam?.id && t.name === teamDraft.name.trim()).map(t =>
                    <small key={t.id}>Existing team · {t.slug}. Check the short name in More before saving.</small>)}
                </Field>
                <Field label="Manager" htmlFor="ea-team-manager-list">
                  <CrmSelect id="ea-team-manager-list" ariaLabel="Manager" value={teamDraft.manager_actor_id}
                    options={[{value:'',label:'Not assigned'},...scimUsers.map(u=>({value:u.id,label:u.display_name}))]}
                    onChange={value=>setTeamDraft(prev=>({...prev,manager_actor_id:value}))}/>

                </Field>
              </div>

              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))' }}>
                {scimUsers.length > 0 && <Field label="Members" htmlFor="ea-member-user-list">
                  <CrmSelect id="ea-member-user-list" ariaLabel="Members" value={memberInput.user_id}
                    options={[{value:'', label:'None'}, ...scimUsers.map(user => ({
                      value:user.id, label:user.display_name || user.user_name,
                      hint:user.email || user.user_name || user.id,
                    }))]}
                    onChange={user_id => {
                      setMemberMissing(false);
                      setMemberInput(prev => ({...prev,user_id}));
                    }} />
                </Field>}
                <Field label="Description" htmlFor="ea-team-desc">
                  <input
                    id="ea-team-desc"
                    className="crm-input"
                    placeholder="North America strategic accounts"
                    value={teamDraft.description}
                    onChange={(e) => setTeamDraft((prev) => ({ ...prev, description: e.target.value }))}
                  />
                </Field>
                <Field label="Member role" htmlFor="ea-member-role">
                  <CrmSelect
                    id="ea-member-role"
                    ariaLabel="Member role"
                    value={memberInput.member_role}
                    options={MEMBER_ROLE_OPTIONS}
                    disabled={busy !== null}
                    onChange={(value) =>
                      setMemberInput((prev) => ({
                        ...prev,
                        member_role: value as 'member' | 'lead' | 'manager',
                      }))
                    }
                  />
                </Field>
                {scimUsers.length === 0 && memberAccount}
                {memberMissing && <span role="alert" className="crm-help">
                  {scimUsers.length ? 'Choose a member.' : 'Enter a member account number.'}
                </span>}
                <button type="button" className="crm-btn" disabled={busy !== null} onClick={addDraftMember}>
                  <Plus size={13} aria-hidden="true" /> Add member
                </button>
                <Disclosure ref={teamOptions} summary="More" openOnError>
                <Field label="Short name" htmlFor="ea-team-slug">
                  <input
                    id="ea-team-slug" readOnly={!!editingTeam}
                    className="crm-input crm-mono"
                    placeholder={teamSlug || "enterprise_west"}
                    value={teamDraft.slug}
                    onChange={(e) => setTeamDraft((prev) => ({ ...prev, slug: e.target.value }))}
                  />
                </Field>
                  <p className="crm-help">Start the short name with a lowercase letter. Use letters, numbers and underscores.</p>
                  {scimUsers.length > 0 && memberAccount}
                  <label>Manager account number<input
                    aria-label="Manager account number" id="ea-team-manager"
                    className="crm-input crm-mono"
                    placeholder="manager_sara"
                    value={teamDraft.manager_actor_id}
                    onChange={(e) => setTeamDraft((prev) => ({ ...prev, manager_actor_id: e.target.value }))}
                  /></label>
              {editingTeam &&
                <ConfirmButton label="Delete team" disabled={!!busy}
                  subject={editingTeam.name+' · '+editingTeam.members.length+' members · '+territories.filter(r=>r.assign_team_id===editingTeam.id).length+' routing rules'}
                  onConfirm={()=>deleteTeam(editingTeam)}/>
              }
                </Disclosure>
              </div>

              {teamDraft.members.length > 0 && (
                <div style={WRAP_ROW}>
                  {teamDraft.members.map((m) => (
                    <span key={m.user_id} className="crm-chip">
                      <span className="crm-mono">{personName(m.user_id)}</span>
                      <span className="crm-dim">({m.member_role})</span>
                      <button
                        type="button"
                        aria-label={`Remove member ${m.user_id}`}
                        onClick={() =>
                          setTeamDraft((prev) => ({
                            ...prev,
                            members: prev.members.filter((item) => item.user_id !== m.user_id),
                          }))
                        }
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

            </SettingsPanel>}
            {teamsLoaded && (teams.length ? <DataTable label="Teams" rows={teams} rowId={t=>t.slug} columns={[
              {id:'team',label:'Team',width:'41%',phone:'primary',cell:t=><span title={t.name}>{teamLabel(t)}</span>},
              {id:'lead',label:'Lead',width:'19%',phone:'secondary',cell:t=>{
                if (!t.manager_actor_id) return 'Not assigned';
                const name = personName(t.manager_actor_id);
                if (name.startsWith('Unknown account (')) return name;
                return <><span aria-hidden className="crm-initials crm-team-lead">
                  {name.trim().split(/\s+/).slice(0,2).map(word=>word[0]).join('').toUpperCase()}
                </span>{name}</>;
              }},
              {id:'members',label:'People',phone:'value',cell:t=>t.members.map(m=>personName(m.user_id)).join(', ') || 'No members'},
              {id:'edit',label:'',width:'6rem',align:'right',phone:'state',cell:t=>
                <Button variant="secondary" disabled={!!busy||creating} onClick={()=>{
                  setMemberMissing(false);
                  setEditingTeam(t);
                  const {slug,name,description,manager_actor_id,members}=t;
                  setTeamDraft({slug,name,description,manager_actor_id,members});
                  setCreating(true);
                }}>Edit</Button>},
            ]}/> : <p>No teams yet</p>)}
          </div>

          </>}
          {page==="teams" ? <Card>
            <CardHeader>
              <CardTitle>Areas</CardTitle>
              <CardDescription><a href="/catalog?tab=capture_rules&view=routing">New leads go to the first area that fits</a></CardDescription>
            </CardHeader>
            {teamsLoaded && <DataTable label="Areas" rows={territories} rowId={r=>r.slug} columns={[
              {id:'area',label:'Area',phone:'primary',cell:r=><SettingsName name={r.name}/>},
              {id:'matches',label:'Fits',phone:'secondary',cell:routingFilters},
              {id:'team',label:'Goes to',width:'24%',phone:'value',cell:r=>destination(r).replace(/Unknown account \([^)]+\)/g,'Not known')},
            ]}/>}
          </Card> : <>
          <div>
            <PageActions title="Rules"><Button variant={creatingRule?'secondary':'ink'} disabled={creatingRule || !teamsLoaded} onClick={()=>{setSample(null);setCreatingRule(true);}}>Add a rule</Button></PageActions>
            {creatingRule && <SettingsPanel inlineActions stackActions hideCancel title="Routing" submit={createTerritory} busy={!!busy} error={error} action="Review rule"
              dirty={JSON.stringify(ruleDraft)!==JSON.stringify(initialRule.current)}
              close={()=>{setCreatingRule(false);setRuleDraft(initialRule.current);}}>
                <Field label="Rule" htmlFor="ea-rule-name">
                  <input
                    id="ea-rule-name"
                    className="crm-input"
                    required
                    placeholder="EMEA Enterprise SaaS"
                    value={ruleDraft.name}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, name: e.target.value }))}
                  />
                </Field>
              <div style={{display:'grid', gridTemplateColumns:'1fr 1fr',gap:'.75rem'}}>
                <Field label="Priority" htmlFor="ea-rule-priority">
                  <input
                    id="ea-rule-priority" title="1–10000, lower numbers run first"
                    className="crm-input crm-num"
                    type="number"
                    min={1}
                    max={10000}
                    value={Number.isNaN(ruleDraft.priority) ? '' : ruleDraft.priority}
                    onChange={(e) =>
                      setRuleDraft((prev) => ({
                        ...prev,
                        priority: e.target.value === '' ? Number.NaN : Number(e.target.value),
                      }))
                    }
                  />
                </Field>
                <Field label="Industry" htmlFor="ea-rule-industries">
                  <input
                    id="ea-rule-industries"
                    className="crm-input"
                    placeholder="Separate industries with commas"
                    value={ruleDraft.industries}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, industries: e.target.value }))}
                  />
                </Field>
              </div>
                <Field label="Assign to" htmlFor="ea-rule-team">
                  <CrmSelect
                    id="ea-rule-team"
                    ariaLabel="Assign team"
                    value={ruleDraft.assign_team_id}
                    options={teamAssignOptions}
                    disabled={busy !== null}
                    onChange={(value) => setRuleDraft((prev) => ({ ...prev, assign_team_id: value }))}
                  />
                </Field>
              <Button type="button" variant="secondary" aria-expanded={!!sample}
                onClick={() => setSample(sample ? null : {
                  industry: industries[0] ?? '', domain: suffixes[0] ?? '', revenue: ruleDraft.min_arr_dollars,
                })}>Test routing</Button>
              {sample && <div className="crm-setting-stack">
                <Field label="Sample industry" htmlFor="ea-sample-industry">
                  <input className="crm-input" id="ea-sample-industry" value={sample.industry}
                    onChange={e => setSample({...sample,industry:e.target.value})} />
                </Field>
                <Field label="Sample website" htmlFor="ea-sample-domain">
                  <input className="crm-input" id="ea-sample-domain" value={sample.domain}
                    onChange={e => setSample({...sample,domain:e.target.value})} />
                </Field>
                <Field label="Sample yearly revenue (USD)" htmlFor="ea-sample-arr">
                  <input className="crm-input" id="ea-sample-arr" inputMode="decimal" value={sample.revenue}
                    onChange={e => setSample({...sample,revenue:e.target.value})} />
                </Field>
                <p className="crm-help" role="status">{matchesDraft ? 'Matches this draft' : 'Does not match this draft'}.
                  {' '}Other rules are ignored. Nothing is assigned and the turn does not move.</p>
              </div>}
              <Disclosure ref={routingOptions} summary="More" openOnError>
                <div className="crm-setting-stack">
                <Field label="Short name" htmlFor="ea-rule-slug">
                  <input
                    id="ea-rule-slug"
                    className="crm-input crm-mono"
                    placeholder={ruleSlug}
                    value={ruleDraft.slug}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, slug: e.target.value }))}
                  />
                </Field>
                <Field label="Object" htmlFor="ea-rule-object">
                  <CrmSelect
                    id="ea-rule-object"
                    ariaLabel="Territory object"
                    value={ruleDraft.object_slug}
                    options={TERRITORY_OBJECT_OPTIONS}
                    disabled={busy !== null}
                    onChange={(value) =>
                      setRuleDraft((prev) => ({
                        ...prev,
                        object_slug: value as 'company' | 'person' | 'deal',
                      }))
                    }
                  />
                </Field>
                <Field label="Domain Suffixes (comma-separated)" htmlFor="ea-rule-domains">
                  <input
                    id="ea-rule-domains"
                    className="crm-input crm-mono"
                    placeholder=".co.uk, .de, .eu"
                    value={ruleDraft.domains_suffix}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, domains_suffix: e.target.value }))}
                  />
                </Field>
                <Field label="Minimum yearly revenue (USD)" htmlFor="ea-rule-arr">
                  <input
                    id="ea-rule-arr"
                    className="crm-input crm-num"
                    type="number"
                    min={0}
                    step={1000}
                    placeholder="50000"
                    value={ruleDraft.min_arr_dollars}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, min_arr_dollars: e.target.value }))}
                  />
                </Field>
                <Field label="Round-Robin Actors (comma-separated)" htmlFor="ea-rule-rr">
                  <input
                    id="ea-rule-rr"
                    className="crm-input crm-mono"
                    placeholder="rep_alice, rep_bob, rep_carol"
                    value={ruleDraft.round_robin_actors}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, round_robin_actors: e.target.value }))}
                  />
                </Field>
                <Field label="Fixed Owner Override (optional)" htmlFor="ea-rule-owner">
                  <input
                    id="ea-rule-owner"
                    className="crm-input crm-mono"
                    placeholder="Leaves round-robin active when blank"
                    value={ruleDraft.assign_owner_id}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, assign_owner_id: e.target.value }))}
                  />
                </Field>
                </div>
              </Disclosure>
              <div className="crm-form-footer">
                <label className="crm-checkbox-label">
                  <Checkbox
                    checked={ruleDraft.enabled}
                    onCheckedChange={checked => setRuleDraft((prev) => ({ ...prev, enabled: checked === true }))}
                  />
                  Enabled
                </label>
                <span className="crm-help">Priority 1–10000, lower numbers run first.</span>
              </div>
            </SettingsPanel>}

            {territories.length === 0 ? (
              teamsLoaded && !loadError && <p className="crm-muted" style={{ margin: 0 }}>
                No territory rules configured yet.
              </p>
            ) : (
              <DataTable label="Who gets new leads" rows={[...territories].sort((a,b)=>a.priority-b.priority)} rowId={r=>r.slug} columns={[
                {id:'rule',label:'Rule, first match wins',width:'40%',phone:'primary',cell:r=>r.name},
                {id:'if',label:'Matches',width:'29%',phone:'secondary',cell:routingFilters},
                {id:'to',label:'Goes to',phone:'value',cell:r=>destination(r).replace(/Unknown account \([^)]+\)/g,'Not known')},
                {id:'state',label:'On',align:'right',width:'5rem',phone:'state',cell:r=><Switch aria-label={r.name} checked={r.enabled} disabled={!!busy} onCheckedChange={()=>toggleRule(r)}/>},
              ]} onOpen={setRouteDetails} rowLabel={r=>r.name}/>
            )}
            {routeDetails && <SidePanel title={routeDetails.name} onClose={() => setRouteDetails(null)}>
              <div className="crm-setting-stack">
                <p>Priority {routeDetails.priority} · {formatHumanLabel(routeDetails.object_slug)}</p>
                {routeDetails.round_robin_actors.length > 0 && <p>Rotation position {routeDetails.round_robin_cursor}</p>}
                <ConfirmButton label="Delete" subject={routeDetails.name} disabled={!!busy}
                  onConfirm={() => { deleteTerritory(routeDetails); setRouteDetails(null); }}/>
              </div>
            </SidePanel>}
          </div>

          <Card>
            <CardHeader>
              <div style={SPREAD_ROW}>
                <div>
                  <CardTitle className="crm-agent-card-title"><button type="button" disabled={!!busy} onClick={() => setSampleOptions(true)}
                    aria-label="Choose record type and region">Try a {simDraft.object_slug}</button></CardTitle>
                  <small className="crm-dim">Nothing is saved and the turn does not move</small>
                </div>
                <button type="submit" className="crm-btn" form="test-routing" disabled={!!busy}>Try</button>
              </div>
            </CardHeader>
            <CardContent>
            <form id="test-routing" style={{maxWidth:800}} onSubmit={runTerritorySimulator} onChange={() => setSimResult(null)}>
              <fieldset className="crm-form-grid" disabled={!!busy}>
                <Field label="Industry" htmlFor="ea-sim-industry">
                  <input
                    id="ea-sim-industry"
                    className="crm-input"
                    placeholder="fintech"
                    value={simDraft.industry}
                    onChange={(e) => setSimDraft((prev) => ({ ...prev, industry: e.target.value }))}
                  />
                </Field>
                <Field label="Website" htmlFor="ea-sim-domain">
                  <input
                    id="ea-sim-domain"
                    className="crm-input"
                    placeholder="acme.co.uk"
                    value={simDraft.domain}
                    onChange={(e) => setSimDraft((prev) => ({ ...prev, domain: e.target.value }))}
                  />
                </Field>
                <Field label={simDraft.object_slug==="company"?"Yearly revenue":"Amount"} htmlFor="ea-sim-arr">
                  <input
                    id="ea-sim-arr"
                    className="crm-input crm-num"
                    inputMode="numeric" pattern="[$]?[0-9,]*" title="Enter whole US dollars"
                    onFocus={()=>setEditingAmount(true)} onBlur={()=>setEditingAmount(false)}
                    placeholder="$120,000"
                    value={editingAmount || !/^\d+$/.test(simDraft.arr_dollars) ? simDraft.arr_dollars :
                      '$'+Number(simDraft.arr_dollars).toLocaleString('en-US')}
                    onChange={(e) => setSimDraft((prev) => ({ ...prev, arr_dollars: e.target.value.replace(/[$,]/g,"") }))}
                  />
                </Field>
              </fieldset>
              {sampleOptions && <SidePanel title="Test options" onClose={() => setSampleOptions(false)}>
                <div className="crm-setting-stack" onChange={() => setSimResult(null)}>
                <Field label="Object" htmlFor="ea-sim-object">
                  <CrmSelect
                    id="ea-sim-object"
                    ariaLabel="Simulator object"
                    value={simDraft.object_slug}
                    options={TERRITORY_OBJECT_OPTIONS}
                    disabled={busy !== null}
                    onChange={(value) => {
                      setSimResult(null);
                      setSimDraft((prev) => ({
                        ...prev,
                        object_slug: value as 'company' | 'person' | 'deal',
                      }));
                    }}
                  />
                </Field>
                <Field label="Region" htmlFor="ea-sim-region">
                  <input
                    id="ea-sim-region"
                    className="crm-input"
                    placeholder="EMEA"
                    value={simDraft.region}
                    onChange={(e) => setSimDraft((prev) => ({ ...prev, region: e.target.value }))}
                  />
                </Field>
                </div>
              </SidePanel>}
            </form>
            {simResult && <div role="status" className="crm-routing-result">
              {simResult.matched_rule ? <span className="crm-state" data-live="true">
                Matches “{simResult.matched_rule.name}”. It would go to {[
                  simResult.assign_owner_id && personName(simResult.assign_owner_id),
                  simResult.assign_team_id && teamNameById(simResult.assign_team_id),
                ].filter(Boolean).join(', ') || 'no one'}.
              </span> : 'No enabled rule matched this record.'}
              {simResult.matched_rule && !territories.some(rule => rule.name === simResult.matched_rule?.name) &&
                <small>The matched rule is missing from this list. Refresh to check the routing setup.</small>}
              {simResult.assign_team_id && !teams.some(team => team.id === simResult.assign_team_id) &&
                <small>The assigned team could not be verified.</small>}
              {simResult.next_round_robin_cursor !== null && <small>Next rotation position {simResult.next_round_robin_cursor}</small>}
            </div>}
            </CardContent>
          </Card>
          </>}
        </div>
      )}

      {/* TAB 2: SSO & SCIM 2.0 */}
      {activeTab === 'sso_scim' && (
        <div className="crm-identity-list">
          <Card className="crm-identity-card">
            <CardHeader><CardTitle>Company sign-in</CardTitle><CardDescription>One sign-in for your team</CardDescription></CardHeader>
            <p className="crm-help" style={{ margin: '0 0 0.75rem' }}>
              Built-in standalone email and password sign-in is active at /sign-in. This panel manages the SAML and OpenID Connect provider directory; interactive browser SAML and OIDC SSO runs via Archway Console or external reverse-proxy SSO.
            </p>
            <div className="crm-identity-row">
              <span>Single sign-on<small>{!known.providers ? 'Status unavailable' : ssoProviders.length ? ssoProviders.length + ' configured' : 'Not set up'}. SAML or OpenID Connect.</small></span>
              <Button variant="secondary" aria-expanded={showSignIn} onClick={() => setShowSignIn(!showSignIn)}>{showSignIn ? 'Close' : 'Set up'}</Button>
            </div>
            {showSignIn && <form onSubmit={createSsoProvider} className="crm-setting-stack" style={{gap:10}}>
              <div className="crm-form-grid">
                <Field label="Name" htmlFor="ea-sso-name">
                  <input
                    id="ea-sso-name"
                    className="crm-input"
                    required
                    placeholder="Okta Workforce SSO"
                    value={ssoDraft.display_name}
                    onChange={(e) => setSsoDraft((prev) => ({ ...prev, display_name: e.target.value }))}
                  />
                </Field>
                <Field label="Protocol" htmlFor="ea-sso-protocol">
                  <CrmSelect
                    id="ea-sso-protocol"
                    ariaLabel="SSO protocol"
                    value={ssoDraft.protocol}
                    options={SSO_PROTOCOL_OPTIONS}
                    disabled={busy !== null}
                    onChange={(value) =>
                      setSsoDraft((prev) => ({ ...prev, protocol: value as 'saml' | 'oidc' }))
                    }
                  />
                </Field>
                <Field label="Default role" htmlFor="ea-sso-role">
                  <CrmSelect
                    id="ea-sso-role"
                    ariaLabel="Default role"
                    value={ssoDraft.default_role}
                    options={SSO_ROLE_OPTIONS}
                    disabled={busy !== null}
                    onChange={(value) =>
                      setSsoDraft((prev) => ({
                        ...prev,
                        default_role: value as SsoProviderItem['default_role'],
                      }))
                    }
                  />
                </Field>
                <Field label="Allowed domains" htmlFor="ea-sso-domains">
                  <input
                    id="ea-sso-domains"
                    className="crm-input crm-mono"
                    placeholder="acme.com, acme.io"
                    aria-describedby="domain-help" value={ssoDraft.domains}
                    onChange={(e) => setSsoDraft((prev) => ({ ...prev, domains: e.target.value }))}
                  /><small id="domain-help">Separate verified domains with commas.</small>
                </Field>
              </div>

              <div className="crm-form-grid">
                <Field label="Short name" htmlFor="ea-sso-slug">
                  <input
                    id="ea-sso-slug"
                    className="crm-input crm-mono"
                    required
                    placeholder="okta-prod"
                    value={ssoDraft.slug}
                    onChange={(e) => setSsoDraft((prev) => ({ ...prev, slug: e.target.value }))}
                  />
                </Field>
                <Field label="Issuer URL (https://)" htmlFor="ea-sso-issuer">
                  <input
                    id="ea-sso-issuer"
                    className="crm-input crm-mono"
                    type="url"
                    required
                    placeholder="https://acme.okta.com/oauth2/default"
                    value={ssoDraft.issuer_url}
                    onChange={(e) => setSsoDraft((prev) => ({ ...prev, issuer_url: e.target.value }))}
                  />
                </Field>
                <Field label="SSO Endpoint URL (https://)" htmlFor="ea-sso-url">
                  <input
                    id="ea-sso-url"
                    className="crm-input crm-mono"
                    type="url"
                    required
                    placeholder="https://acme.okta.com/app/archway/sso/saml"
                    value={ssoDraft.sso_url}
                    onChange={(e) => setSsoDraft((prev) => ({ ...prev, sso_url: e.target.value }))}
                  />
                </Field>
              </div>

              <div className="crm-form-grid">
                {ssoDraft.protocol === 'oidc' ? (
                  <Disclosure ref={identityOptions} summary="For developers" openOnError>
                    <Field label="OIDC Client ID" htmlFor="ea-sso-client-id">
                      <input
                        id="ea-sso-client-id"
                        className="crm-input crm-mono"
                        placeholder="0oa1bc2def3..."
                        value={ssoDraft.client_id}
                        onChange={(e) => setSsoDraft((prev) => ({ ...prev, client_id: e.target.value }))}
                      />
                    </Field>
                    <Field label="Client Secret Ref ($secretRef)" htmlFor="ea-sso-secret-ref">
                      <input
                        id="ea-sso-secret-ref"
                        className="crm-input crm-mono"
                        autoComplete="off"
                        placeholder="env:OKTA_OIDC_SECRET"
                        value={ssoDraft.client_credential_ref}
                        onChange={(e) => setSsoDraft((prev) => ({ ...prev, client_credential_ref: e.target.value }))}
                      />
                    </Field>
                  </Disclosure>
                ) : (
                  <Field label="SAML Certificate SHA-256 Fingerprint" htmlFor="ea-sso-fingerprint">
                    <input
                      id="ea-sso-fingerprint"
                      className="crm-input crm-mono"
                      placeholder="AA:BB:CC:DD:... (64 hex chars)"
                      value={ssoDraft.certificate_fingerprint_sha256}
                      onChange={(e) =>
                        setSsoDraft((prev) => ({ ...prev, certificate_fingerprint_sha256: e.target.value }))
                      }
                    />
                  </Field>
                )}
              </div>

              <div className="crm-identity-actions">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '1rem' }}>
                  <label className="crm-checkbox-label">
                    <Checkbox
                      checked={ssoDraft.jit_provisioning}
                      onCheckedChange={checked => setSsoDraft((prev) => ({ ...prev, jit_provisioning: checked === true }))}
                    />
                    Add people at first sign-in
                  </label>
                  <label className="crm-checkbox-label">
                    <Checkbox
                      checked={ssoDraft.enabled}
                      onCheckedChange={checked => setSsoDraft((prev) => ({ ...prev, enabled: checked === true }))}
                    />
                    Enabled
                  </label>
                </div>
                <Button type="submit" variant="ink" disabled={busy !== null}>
                  {busy === 'create_sso' && !dialog ? 'Saving...' : 'Review sign-in'}
                </Button>
              </div>
            </form>}

            {ssoProviders.length > 0 && (
              <ul style={LIST}>
                {ssoProviders.map((p) => (
                  <li key={p.slug} style={ROW}>
                    <div style={SPREAD_ROW}>
                      <div style={WRAP_ROW}>
                        <strong style={{ fontSize: '0.875rem' }}>{p.display_name}</strong>
                        <span className="crm-pill crm-pill-agent">{p.protocol === 'saml' ? 'SAML 2.0' : 'OIDC'}</span>
                        <span className={`crm-pill ${p.enabled ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                          {p.enabled ? 'Enabled' : 'Disabled'}
                        </span>
                        <span className="crm-pill">Role: {formatHumanLabel(p.default_role)}</span>
                        <span>{p.jit_provisioning ? 'Add people at first sign-in' : 'Existing people only'}</span>
                      </div>
                      <ConfirmButton
                        label="Remove"
                        subject={p.display_name}
                        disabled={busy !== null}
                        onConfirm={() => deleteSsoProvider(p)}
                      />
                    </div>
                    <div className="crm-dim crm-mono" style={{ overflowWrap: 'anywhere' }}>
                      Issuer: {p.issuer_url}
                    </div>
                    <div className="crm-dim crm-mono" style={{ overflowWrap: 'anywhere' }}>
                      SSO: {p.sso_url}
                    </div>
                    {p.domains.length > 0 && (
                      <div style={WRAP_ROW}>
                        {p.domains.map((d) => (
                          <span key={d} className="crm-pill crm-mono">
                            @{d}
                          </span>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card className="crm-identity-card">
            <CardHeader><CardTitle>Add and remove people by itself</CardTitle><CardDescription>From your identity service (SCIM)</CardDescription></CardHeader>
            <div className="crm-identity-row">
              <span>Access key<small>{!known.keys ? 'Status unavailable' : scimTokens.length ? scimTokens.length+' keys' : mintedToken ? 'Key created. Refresh to check the list.' : 'None made'}</small></span>
              <Button variant="secondary" aria-expanded={showKey} onClick={() => setShowKey(!showKey)}>{showKey ? 'Close' : 'Make a key'}</Button>
            </div>
              {scimUsers.length ? <DataTable label="Provisioned SCIM users" rows={scimUsers}
                rowId={user => user.id || user.user_name} columns={[
                  {id:'person', label:'Person', phone:'primary', width:'75%', cell:user => user.display_name || user.email || user.user_name,
                   detail:user => <span>{user.email || user.user_name || user.display_name} · {user.role ? formatHumanLabel(user.role) : 'Not known'} · Groups {user.group_count?.toLocaleString() ?? 'Not known'}
                     {' · '}Updated {user.updated_at ? formatRelativeTime(user.updated_at) : 'Not known'}</span>},
                  {id:'access', label:'Access', phone:'value', cell:user => user.active == null ? '—' : user.active ? <span style={{fontSize:14,fontWeight:400,color:'var(--ds-foreground)'}}>Active</span> : <span className="crm-pill-warn">Suspended</span>},
                ]} /> : !known.users && <p className="crm-help">Directory unavailable.</p>}
            {showKey && <form onSubmit={mintScimToken} className="crm-setting-stack" style={{gap:10}}>
              <div className="crm-form-grid">
                <Field label="New key label" htmlFor="ea-scim-label">
                  <input
                    id="ea-scim-label"
                    className="crm-input"
                    required
                    placeholder="Okta SCIM Directory Sync"
                    value={scimLabel}
                    onChange={(e) => setScimLabel(e.target.value)}
                  />
                </Field>
                <div className="crm-form-field">
                  <span className="crm-help">Write access</span>
                  {SCIM_SCOPES.filter(scope => scope.id.endsWith(':write')).map(scope =>
                    <label key={scope.id} className="crm-checkbox-label">
                      <Checkbox checked={scimScopes.includes(scope.id)} onCheckedChange={() => toggleScimScope(scope.id)} />
                      {scope.id === 'users:write' ? 'Users' : 'Groups'}
                    </label>)}
                  <Disclosure summary="More">
                    {SCIM_SCOPES.filter(scope => scope.id.endsWith(':read')).map(scope =>
                      <label key={scope.id} className="crm-checkbox-label">
                        <Checkbox checked={scimScopes.includes(scope.id)} onCheckedChange={() => toggleScimScope(scope.id)} />
                        {scope.label}
                      </label>)}
                  </Disclosure>
                  {scimScopes.some(id => id.endsWith(':read')) && <p className="crm-help">
                    {SCIM_SCOPES.filter(s => scimScopes.includes(s.id) && s.id.endsWith(':read')).map(s => s.label).join(', ')}
                  </p>}
                </div>
              </div>
              <div className="crm-identity-actions">
                <span className="crm-dim">Choose at least one permission. You’ll see the key only once.</span>
                <Button variant="ink" type="submit" disabled={busy !== null}>
                  {busy === 'mint_scim' ? 'Creating…' : 'Create key'}
                </Button>
              </div>
            </form>}

            {mintedToken && (
              <div
                className="crm-subtle-banner"
                role="status"
                style={{ borderColor: 'color-mix(in srgb, var(--ds-success) 35%, transparent)', alignItems: 'start' }}
              >
                <div style={{ display: 'grid', gap: '0.375rem', flex: '1 1 14rem', minWidth: 0 }}>
                  <strong style={{ fontSize: '0.8125rem' }}>
                    One-time access key for {mintedToken.label} (copy now — shown once)
                  </strong>
                  <code className="crm-mono" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere', wordBreak: 'break-all' }}>
                    {mintedToken.raw_token}
                  </code>
                </div>
                <div style={WRAP_ROW}>
                  <button
                    type="button"
                    className="crm-btn crm-btn-primary crm-btn-sm"
                    onClick={() => void copyText('minted_scim', mintedToken.raw_token)}
                  >
                    {copiedKey === 'minted_scim' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    {copiedKey === 'minted_scim' ? 'Copied' : 'Copy key'}
                  </button>
                  <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setMintedToken(null)}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {scimTokens.length > 0 && (
              <ul style={LIST}>
                {scimTokens.map((t) => (
                  <li key={t.id} style={ROW}>
                    <div style={SPREAD_ROW}>
                      <div style={WRAP_ROW}>
                        <strong style={{ fontSize: '0.875rem' }}>{t.label}</strong>
                        <span className="crm-pill crm-mono">{t.token_prefix}…</span>
                        <span className={`crm-pill ${t.active ? 'crm-pill-ok' : 'crm-pill-danger'}`}>
                          {t.active ? 'Active' : 'Revoked'}
                        </span>
                      </div>
                      {t.active && (
                        <ConfirmButton
                          label="Revoke"
                          subject={t.label}
                          disabled={busy !== null}
                          onConfirm={() => revokeScimToken(t)}
                        />
                      )}
                    </div>
                    <div style={WRAP_ROW}>
                      {t.scopes.map((sc) => (
                        <span key={sc} className="crm-pill crm-mono">
                          {sc}
                        </span>
                      ))}
                      <span className="crm-dim">
                        Created {formatRelativeTime(t.created_at)}
                        {t.last_used_at ? ` · Last used ${formatRelativeTime(t.last_used_at)}` : ' · Never used'}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <div className="crm-identity-address">
              <span>Address to give your identity service<small>{cleanApiBase}/v1/scim/v2</small></span>
              <button type="button" className="crm-btn" onClick={() => void copyText('scim_base', cleanApiBase+'/v1/scim/v2')}>
                {copiedKey === 'scim_base' ? 'Copied' : 'Copy'}
              </button>
            </div>
          </Card>

        </div>
      )}

      {/* TAB 3: CONNECTOR CATALOG */}
      {activeTab === 'catalog' && (
        <div className="crm-section">
          <div style={SPREAD_ROW}>
            <p className="crm-muted" style={{ margin: 0 }}>
              Pre-built recipes for billing, engineering, messaging, CDP, support, and warehouse pipelines.
            </p>
            {catalogLoaded && !loadError && <span className="crm-dim crm-num">{catalog.length} connectors</span>}
          </div>

          {catalog.length === 0 && loadingTab !== 'catalog' ? (
            <p className="crm-muted" style={{ margin: 0 }}>
              Click Refresh to load the Archway CRM Connector Catalog.
            </p>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 19rem), 1fr))',
                gap: '0.75rem',
                minWidth: 0,
              }}
            >
              {catalog.map((item) => {
                const endpoint = item.default_endpoint.startsWith('/')
                  ? `${cleanApiBase}${item.default_endpoint}`
                  : item.default_endpoint;
                const copyId = `cat:${item.slug}`;
                return (
                  <article key={item.slug} style={{ ...ROW, alignContent: 'start', gap: '0.5rem' }}>
                    <div style={SPREAD_ROW}>
                      <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                        <Blocks size={14} aria-hidden="true" /> {item.name}
                      </strong>
                      <span className={`crm-pill ${transportTone(item.transport)}`}>
                        {formatHumanLabel(item.transport)}
                      </span>
                    </div>

                    <div style={WRAP_ROW}>
                      {item.category && <span className="crm-pill">{formatHumanLabel(item.category)}</span>}
                      {item.auth_kind && <span className="crm-pill crm-mono">{item.auth_kind}</span>}
                    </div>

                    <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                      {item.description}
                    </p>

                    <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                      <div style={SPREAD_ROW}>
                        <span className="crm-kpi-label">Default Endpoint</span>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          onClick={() => void copyText(copyId, endpoint)}
                        >
                          {copiedKey === copyId ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                          {copiedKey === copyId ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <code className="crm-mono" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                        {item.default_endpoint}
                      </code>
                    </div>

                    {item.sample_events.length > 0 && (
                      <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                        <span className="crm-kpi-label">Sample Events</span>
                        <div style={WRAP_ROW}>
                          {item.sample_events.map((ev) => (
                            <span key={ev} className="crm-pill crm-mono" style={WRAP_PILL}>
                              {ev}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {item.setup_steps.length > 0 && (
                      <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                        <span className="crm-kpi-label">Setup Guide</span>
                        <ol style={{ margin: 0, paddingLeft: '1.125rem', display: 'grid', gap: '0.25rem', fontSize: '0.8125rem' }}>
                          {item.setup_steps.map((step, idx) => (
                            <li key={idx} className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                              {step}
                            </li>
                          ))}
                        </ol>
                      </div>
                    )}

                    {isSafeHttpsUrl(item.docs_url) && (
                      <div>
                        <a
                          href={item.docs_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="crm-btn crm-btn-sm"
                        >
                          Docs <ExternalLink size={11} aria-hidden="true" />
                        </a>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: BROWSER CLIPPER EXTENSION */}
      {activeTab === 'clipper' && (
        <div className="crm-section">
          <div style={ROW}>
            <div style={SPREAD_ROW}>
              <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <Chrome size={15} aria-hidden="true" /> Archway CRM Browser Clipper (Manifest V3)
              </strong>
              <span className="crm-pill crm-pill-ok">Chrome · Arc · Brave</span>
            </div>
            <p className="crm-muted" style={{ margin: 0 }}>
              Zero-dependency Chromium extension for 1-click prospect capture, live duplicate lookup, and a Record 360 side panel.
            </p>

            <div style={FORM_GRID}>
              <div style={ROW}>
                <div style={SPREAD_ROW}>
                  <span className="crm-kpi-label">Target API URL</span>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    onClick={() => void copyText('clipper_api', cleanApiBase)}
                  >
                    {copiedKey === 'clipper_api' ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                    {copiedKey === 'clipper_api' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <code className="crm-mono" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere' }}>
                  {cleanApiBase}
                </code>
                <span className="crm-dim crm-mono" style={{ overflowWrap: 'anywhere' }}>
                  Saves go to: POST {cleanApiBase}/v1/mcp
                </span>
              </div>

              <div style={ROW}>
                <span className="crm-kpi-label">Agent Key Tools &amp; Permissions</span>
                <div style={WRAP_ROW}>
                  <span className="crm-pill crm-mono">crm_clip_upsert</span>
                  <span className="crm-pill crm-mono">crm_hybrid_search</span>
                  <span className="crm-pill crm-mono">crm_log_activity</span>
                </div>
                <div className="crm-dim">
                  Saving a clip and its note needs only <code className="crm-mono">crm_clip_upsert</code>. The other two
                  cover lookups and sidebar notes. Add <code className="crm-mono">crm_ask_revenue_agent</code> only for the
                  sidebar Ask box.
                </div>
                <div className="crm-dim">
                  A repeat clip of a known company or person keeps the stored name. It fills in a missing first or last name only
                  when the other one matches.
                </div>
                <div className="crm-dim">
                  Manifest V3 browser permissions: <code className="crm-mono">activeTab</code>,{' '}
                  <code className="crm-mono">storage</code>, <code className="crm-mono">sidePanel</code> (no broad tab spying).
                </div>
              </div>
            </div>

            <div style={ROW}>
              <span className="crm-kpi-label">Load Unpacked in Chrome, Arc, or Brave</span>
              <ol style={{ margin: 0, paddingLeft: '1.25rem', display: 'grid', gap: '0.375rem', fontSize: '0.8125rem' }}>
                <li>
                  Build the extension bundle with{' '}
                  <code className="crm-mono">pnpm --filter @archwayai/crm-extension build</code> to populate{' '}
                  <code className="crm-mono">apps/extension/dist</code>.
                </li>
                <li>
                  Open <code className="crm-mono">chrome://extensions</code> (or{' '}
                  <code className="crm-mono">arc://extensions</code> / <code className="crm-mono">brave://extensions</code>)
                  and enable <strong>Developer mode</strong>.
                </li>
                <li>
                  Click <strong>Load unpacked</strong> and select the{' '}
                  <code className="crm-mono">apps/extension/dist</code> folder.
                </li>
                <li>
                  Pin <strong>Archway CRM Clipper</strong>, enter the Target API URL above and an agent key that names the tools above, and test on any LinkedIn or Gmail tab.
                </li>
              </ol>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))',
              gap: '0.75rem',
              minWidth: 0,
            }}
          >
            {CLIPPER_SURFACES.map((surface) => (
              <div key={surface.id} style={{ ...ROW, alignContent: 'start' }}>
                <div style={SPREAD_ROW}>
                  <strong style={{ fontSize: '0.875rem' }}>{surface.title}</strong>
                  <span className="crm-pill crm-pill-agent">{surface.badge}</span>
                </div>
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                  {surface.summary}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
