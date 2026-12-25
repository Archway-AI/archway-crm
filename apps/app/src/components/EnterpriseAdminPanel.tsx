'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Blocks,
  Building2,
  Check,
  Chrome,
  Compass,
  Copy,
  ExternalLink,
  KeyRound,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Users,
  X,
} from 'lucide-react';
import type {
  ScimTokenCreate,
  SsoProviderUpsert,
  TeamUpsert,
  TerritoryRuleUpsert,
} from '@archwayai/crm-contracts';
import { asObject, asText, crmRequest, errorMessage, type JsonObject } from '@/components/RevenueAgentDrawer';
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
  { id: 'users:read', label: 'users:read' },
  { id: 'users:write', label: 'users:write' },
  { id: 'groups:read', label: 'groups:read' },
  { id: 'groups:write', label: 'groups:write' },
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
  { value: 'oidc', label: 'OIDC', hint: 'OAuth 2.0 / OpenID Connect client' },
];

const SSO_ROLE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'rep', label: 'Rep' },
  { value: 'manager', label: 'Manager' },
  { value: 'admin', label: 'Admin' },
  { value: 'read_only', label: 'Read Only' },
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
  conditions: {
    industries: string[];
    domains_suffix: string[];
    min_arr_cents: number | null;
    regions: string[];
  };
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
  active: boolean;
  group_count: number;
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

function parseTeams(json: JsonObject): TeamItem[] {
  return asRows(json.teams)
    .map((row) => ({
      id: asId(row.id),
      slug: asText(row.slug),
      name: asText(row.name) || asText(row.slug),
      description: asText(row.description),
      manager_actor_id: asText(row.manager_actor_id),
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
      const minArr = cond.min_arr_cents == null ? null : Number(cond.min_arr_cents);
      return {
        id: asId(row.id),
        slug: asText(row.slug),
        name: asText(row.name) || asText(row.slug),
        priority: Number(row.priority ?? 100) || 100,
        enabled: row.enabled !== false,
        object_slug: safeObj,
        conditions: {
          industries: asStringList(cond.industries),
          domains_suffix: asStringList(cond.domains_suffix),
          min_arr_cents: minArr !== null && Number.isFinite(minArr) ? minArr : null,
          regions: asStringList(cond.regions),
        },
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
        display_name: asText(row.displayName, row.display_name, row.userName) || 'Unnamed User',
        email: asText(emails[0]?.value, row.email, row.userName),
        role: asText(roles[0]?.value, row.role) || 'rep',
        active: row.active !== false,
        group_count: groups.length || asStringList(row.team_ids).length,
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
  apiBaseUrl = 'https://api.crm.archwayai.com',
  initialData = null,
  deferLoad = true,
}: EnterpriseAdminPanelProps = {}) {
  const cleanApiBase = apiBaseUrl.replace(/\/+$/, '');
  const [activeTab, setActiveTab] = useState<AdminTab>('teams');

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
  const [teamDraft, setTeamDraft] = useState({
    slug: '',
    name: '',
    description: '',
    manager_actor_id: '',
    members: [] as Array<{ user_id: string; member_role: 'member' | 'lead' | 'manager' }>,
  });
  const [memberInput, setMemberInput] = useState({ user_id: '', member_role: 'member' as 'member' | 'lead' | 'manager' });

  // Territory rule creation state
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

  // Territory dry-run simulator state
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
      const [teamsJson, rulesJson] = await Promise.all([
        crmRequest('admin/teams'),
        crmRequest('admin/territories'),
      ]);
      if (seq !== loadSeq.current) return;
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
    setLoadError(null);
    try {
      const warnings: string[] = [];
      const [ssoJson, tokensJson, usersJson] = await Promise.all([
        crmRequest('admin/sso'),
        crmRequest('admin/scim/tokens').catch((err) => {
          warnings.push(`SCIM tokens: ${errorMessage(err)}`);
          return { tokens: [] } as JsonObject;
        }),
        fetchScimUsersJson().catch((err) => {
          warnings.push(`SCIM users: ${errorMessage(err)}`);
          return { Resources: [] } as JsonObject;
        }),
      ]);
      if (seq !== loadSeq.current) return;
      setSsoProviders(parseSsoProviders(ssoJson));
      setScimTokens(parseScimTokens(tokensJson));
      setScimUsers(parseScimUsers(usersJson));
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
      setSsoProviders(parseSsoProviders(data.sso));
      setSsoLoaded(true);
    }
    if (data.scim_tokens) {
      setScimTokens(parseScimTokens(data.scim_tokens));
      setSsoLoaded(true);
    }
    if (data.scim_users) {
      setScimUsers(parseScimUsers(data.scim_users));
      setSsoLoaded(true);
    }
    if (data.catalog) {
      setCatalog(parseCatalog(data.catalog));
      setCatalogLoaded(true);
    }
  }, [initialKey]);

  useEffect(() => {
    if (deferLoad || teamsLoaded) return;
    void loadTeamsAndTerritories();
  }, [deferLoad, teamsLoaded, loadTeamsAndTerritories]);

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

  const addDraftMember = () => {
    const uid = memberInput.user_id.trim();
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
      const slug = teamDraft.slug.trim();
      const name = teamDraft.name.trim();
      if (!TEAM_SLUG_RE.test(slug)) {
        throw new Error('Team slug must start with a lowercase letter and use only lowercase letters, numbers, and underscores.');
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
        ...(members.length > 0 ? { members } : {}),
      };
      await crmRequest('admin/teams', 'POST', payload as unknown as JsonObject);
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
      return `Deleted team "${team.name}".`;
    });

  const createTerritory = (e: FormEvent) => {
    e.preventDefault();
    void run('create_territory', async () => {
      const slug = ruleDraft.slug.trim();
      const name = ruleDraft.name.trim();
      if (!SLUG_RE.test(slug)) {
        throw new Error('Rule slug must start with a lowercase letter and use letters, numbers, hyphens, or underscores.');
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
        throw new Error(`Domain suffix "${shortSuffix}" must be at least 2 characters (for example, .co.uk or .de).`);
      }
      const domainsSuffix = rawSuffixes;
      const arrDollars = ruleDraft.min_arr_dollars.trim() ? Number(ruleDraft.min_arr_dollars) : null;
      if (arrDollars !== null && (!Number.isFinite(arrDollars) || arrDollars < 0)) {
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
      await crmRequest('admin/territories', 'POST', payload as unknown as JsonObject);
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
      return matched
        ? `Matched rule "${matched.name}" (priority ${matched.priority}).`
        : 'Dry run completed with no matching territory rule.';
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
      await crmRequest('admin/sso', 'POST', payload as unknown as JsonObject);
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
      return `Minted SCIM 2.0 token "${label}". Copy it now — it will not be shown again.`;
    });
  };

  const revokeScimToken = (token: ScimTokenItem) =>
    void run(`revoke_scim:${token.id}`, async () => {
      await crmRequest(`admin/scim/tokens/${encodeURIComponent(token.id)}`, 'DELETE');
      setScimTokens((prev) => prev.map((t) => (t.id === token.id ? { ...t, active: false } : t)));
      return `Revoked SCIM token "${token.label}".`;
    });

  const teamAssignOptions = useMemo<readonly CrmSelectOption[]>(
    () => [
      { value: '', label: 'No team assignment' },
      ...teams.map((t) => ({ value: t.id, label: t.name, hint: t.slug })),
    ],
    [teams],
  );

  const teamNameById = (teamId: string | null): string => {
    if (!teamId) return 'Unassigned';
    return teams.find((t) => t.id === teamId)?.name ?? teamId;
  };

  const activeTabLoaded =
    activeTab === 'teams' ? teamsLoaded : activeTab === 'sso_scim' ? ssoLoaded : activeTab === 'catalog' ? catalogLoaded : true;

  return (
    <section className="crm-card" style={CARD} aria-label="Enterprise administration" aria-busy={loadingTab !== null}>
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

      <PanelStatus
        loading={loadingTab === activeTab}
        loadError={loadError}
        onReload={refreshActiveTab}
        error={error}
        notice={notice}
      />

      {/* TAB 1: TEAMS & TERRITORIES */}
      {activeTab === 'teams' && (
        <div className="crm-section">
          {/* Sales Teams */}
          <div style={ROW}>
            <div style={SPREAD_ROW}>
              <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <Users size={15} aria-hidden="true" /> Sales Teams
              </strong>
              <span className="crm-dim crm-num">{teams.length} teams</span>
            </div>

            <form onSubmit={createTeam} className="crm-form-panel">
              <div className="crm-form-grid">
                <Field label="Team Slug" htmlFor="ea-team-slug">
                  <input
                    id="ea-team-slug"
                    className="crm-input crm-mono"
                    required
                    placeholder="enterprise_west"
                    value={teamDraft.slug}
                    onChange={(e) => setTeamDraft((prev) => ({ ...prev, slug: e.target.value }))}
                  />
                </Field>
                <Field label="Team Name" htmlFor="ea-team-name">
                  <input
                    id="ea-team-name"
                    className="crm-input"
                    required
                    placeholder="Enterprise West"
                    value={teamDraft.name}
                    onChange={(e) => setTeamDraft((prev) => ({ ...prev, name: e.target.value }))}
                  />
                </Field>
                <Field label="Manager Actor ID" htmlFor="ea-team-manager">
                  <input
                    id="ea-team-manager"
                    className="crm-input crm-mono"
                    placeholder="manager_sara"
                    value={teamDraft.manager_actor_id}
                    onChange={(e) => setTeamDraft((prev) => ({ ...prev, manager_actor_id: e.target.value }))}
                  />
                </Field>
                <Field label="Description" htmlFor="ea-team-desc">
                  <input
                    id="ea-team-desc"
                    className="crm-input"
                    placeholder="North America strategic accounts"
                    value={teamDraft.description}
                    onChange={(e) => setTeamDraft((prev) => ({ ...prev, description: e.target.value }))}
                  />
                </Field>
              </div>

              <div className="crm-form-grid" style={{ gridTemplateColumns: 'minmax(min(100%, 11rem), 1fr) minmax(min(100%, 10rem), 0.9fr) auto' }}>
                <Field label="Add Member User ID" htmlFor="ea-member-user">
                  <input
                    id="ea-member-user"
                    className="crm-input crm-mono"
                    placeholder="rep_alex"
                    value={memberInput.user_id}
                    onChange={(e) => setMemberInput((prev) => ({ ...prev, user_id: e.target.value }))}
                  />
                </Field>
                <Field label="Member Role" htmlFor="ea-member-role">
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
                <button type="button" className="crm-btn" disabled={busy !== null} onClick={addDraftMember}>
                  <Plus size={13} aria-hidden="true" /> Add Member
                </button>
              </div>

              {teamDraft.members.length > 0 && (
                <div style={WRAP_ROW}>
                  {teamDraft.members.map((m) => (
                    <span key={m.user_id} className="crm-chip">
                      <span className="crm-mono">{m.user_id}</span>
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

              <div className="crm-form-footer">
                <span className="crm-dim">Slug must start with a lowercase letter and use letters, numbers, or underscores.</span>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={busy !== null}>
                  {busy === 'create_team' ? 'Saving...' : 'Save Team'}
                </button>
              </div>
            </form>

            {teams.length === 0 ? (
              <p className="crm-muted" style={{ margin: 0 }}>
                {teamsLoaded ? 'No sales teams defined yet.' : 'Click Load Data to inspect existing teams and territory rules.'}
              </p>
            ) : (
              <ul style={LIST}>
                {teams.map((team) => (
                  <li key={team.slug} style={ROW}>
                    <div style={SPREAD_ROW}>
                      <div style={WRAP_ROW}>
                        <strong style={{ fontSize: '0.875rem' }}>{team.name}</strong>
                        <span className="crm-pill crm-mono">{team.slug}</span>
                        {team.manager_actor_id && (
                          <span className="crm-pill crm-pill-agent" style={WRAP_PILL}>
                            Manager: {team.manager_actor_id}
                          </span>
                        )}
                      </div>
                      <ConfirmButton
                        label="Delete"
                        subject={team.name}
                        disabled={busy !== null}
                        onConfirm={() => deleteTeam(team)}
                      />
                    </div>
                    {team.description && <div className="crm-dim">{team.description}</div>}
                    <div style={WRAP_ROW}>
                      {team.members.length === 0 ? (
                        <span className="crm-dim">No members assigned</span>
                      ) : (
                        team.members.map((m) => (
                          <span key={`${team.slug}:${m.user_id}`} className="crm-pill crm-mono" style={WRAP_PILL}>
                            {m.user_id} · {m.member_role}
                          </span>
                        ))
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Priority Territory Rules */}
          <div style={ROW}>
            <div style={SPREAD_ROW}>
              <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <Compass size={15} aria-hidden="true" /> Priority Territory Rules
              </strong>
              <span className="crm-dim crm-num">{territories.length} rules · lowest priority wins</span>
            </div>

            <form onSubmit={createTerritory} className="crm-form-panel">
              <div className="crm-form-grid">
                <Field label="Rule Slug" htmlFor="ea-rule-slug">
                  <input
                    id="ea-rule-slug"
                    className="crm-input crm-mono"
                    required
                    placeholder="emea-enterprise"
                    value={ruleDraft.slug}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, slug: e.target.value }))}
                  />
                </Field>
                <Field label="Rule Name" htmlFor="ea-rule-name">
                  <input
                    id="ea-rule-name"
                    className="crm-input"
                    required
                    placeholder="EMEA Enterprise SaaS"
                    value={ruleDraft.name}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, name: e.target.value }))}
                  />
                </Field>
                <Field label="Priority (1–10000)" htmlFor="ea-rule-priority">
                  <input
                    id="ea-rule-priority"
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
              </div>

              <div className="crm-form-grid">
                <Field label="Industries (comma-separated)" htmlFor="ea-rule-industries">
                  <input
                    id="ea-rule-industries"
                    className="crm-input"
                    placeholder="fintech, saas, logistics"
                    value={ruleDraft.industries}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, industries: e.target.value }))}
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
                <Field label="Min ARR (USD)" htmlFor="ea-rule-arr">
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
                <Field label="Assign Team (optional)" htmlFor="ea-rule-team">
                  <CrmSelect
                    id="ea-rule-team"
                    ariaLabel="Assign team"
                    value={ruleDraft.assign_team_id}
                    options={teamAssignOptions}
                    disabled={busy !== null}
                    onChange={(value) => setRuleDraft((prev) => ({ ...prev, assign_team_id: value }))}
                  />
                </Field>
              </div>

              <div className="crm-form-grid">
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

              <div className="crm-form-footer">
                <label className="crm-checkbox-label">
                  <input
                    type="checkbox"
                    checked={ruleDraft.enabled}
                    onChange={(e) => setRuleDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
                  />
                  Enabled
                </label>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={busy !== null}>
                  {busy === 'create_territory' ? 'Saving...' : 'Save Rule'}
                </button>
              </div>
            </form>

            {territories.length === 0 ? (
              <p className="crm-muted" style={{ margin: 0 }}>
                {teamsLoaded ? 'No territory rules configured yet.' : 'Load data or create a priority rule above.'}
              </p>
            ) : (
              <ul style={LIST}>
                {territories.map((rule) => (
                  <li key={rule.slug} style={ROW}>
                    <div style={SPREAD_ROW}>
                      <div style={WRAP_ROW}>
                        <span className="crm-pill crm-num">P{rule.priority}</span>
                        <strong style={{ fontSize: '0.875rem' }}>{rule.name}</strong>
                        <span className="crm-pill">{formatHumanLabel(rule.object_slug)}</span>
                        <span className={`crm-pill ${rule.enabled ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                          {rule.enabled ? 'Active' : 'Paused'}
                        </span>
                      </div>
                      <ConfirmButton
                        label="Delete"
                        subject={rule.name}
                        disabled={busy !== null}
                        onConfirm={() => deleteTerritory(rule)}
                      />
                    </div>
                    <div style={WRAP_ROW}>
                      {rule.conditions.industries.length > 0 && (
                        <span className="crm-pill" style={WRAP_PILL}>
                          Industries: {rule.conditions.industries.join(', ')}
                        </span>
                      )}
                      {rule.conditions.domains_suffix.length > 0 && (
                        <span className="crm-pill crm-mono" style={WRAP_PILL}>
                          Suffix: {rule.conditions.domains_suffix.join(', ')}
                        </span>
                      )}
                      {rule.conditions.min_arr_cents !== null && (
                        <span className="crm-pill crm-num">
                          Min ARR: {formatCurrencyCents(rule.conditions.min_arr_cents)}
                        </span>
                      )}
                      {rule.assign_team_id && (
                        <span className="crm-pill crm-pill-agent" style={WRAP_PILL}>
                          Team: {teamNameById(rule.assign_team_id)}
                        </span>
                      )}
                      {rule.assign_owner_id ? (
                        <span className="crm-pill crm-mono">Owner: {rule.assign_owner_id}</span>
                      ) : rule.round_robin_actors.length > 0 ? (
                        <span className="crm-pill crm-mono" style={WRAP_PILL}>
                          Round-robin ({rule.round_robin_actors.length}): {rule.round_robin_actors.join(', ')} · cursor #{rule.round_robin_cursor}
                        </span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Live Territory Routing Dry-Run Simulator */}
          <div style={ROW} aria-label="Test territory routing simulator">
            <div style={SPREAD_ROW}>
              <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <Play size={14} aria-hidden="true" /> Test Territory Routing (Dry-Run)
              </strong>
              <span className="crm-dim">Zero-write evaluation · round-robin cursor unchanged</span>
            </div>

            <form onSubmit={runTerritorySimulator} className="crm-form-panel">
              <div className="crm-form-grid">
                <Field label="Object" htmlFor="ea-sim-object">
                  <CrmSelect
                    id="ea-sim-object"
                    ariaLabel="Simulator object"
                    value={simDraft.object_slug}
                    options={TERRITORY_OBJECT_OPTIONS}
                    disabled={busy !== null}
                    onChange={(value) =>
                      setSimDraft((prev) => ({
                        ...prev,
                        object_slug: value as 'company' | 'person' | 'deal',
                      }))
                    }
                  />
                </Field>
                <Field label="Industry" htmlFor="ea-sim-industry">
                  <input
                    id="ea-sim-industry"
                    className="crm-input"
                    placeholder="fintech"
                    value={simDraft.industry}
                    onChange={(e) => setSimDraft((prev) => ({ ...prev, industry: e.target.value }))}
                  />
                </Field>
                <Field label="Domain" htmlFor="ea-sim-domain">
                  <input
                    id="ea-sim-domain"
                    className="crm-input crm-mono"
                    placeholder="acme.co.uk"
                    value={simDraft.domain}
                    onChange={(e) => setSimDraft((prev) => ({ ...prev, domain: e.target.value }))}
                  />
                </Field>
                <Field label="ARR / Amount (USD)" htmlFor="ea-sim-arr">
                  <input
                    id="ea-sim-arr"
                    className="crm-input crm-num"
                    type="number"
                    min={0}
                    placeholder="120000"
                    value={simDraft.arr_dollars}
                    onChange={(e) => setSimDraft((prev) => ({ ...prev, arr_dollars: e.target.value }))}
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
              <div className="crm-form-footer">
                <span className="crm-dim">Tests matching rules without advancing the live round-robin cursor.</span>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={busy !== null}>
                  <Play size={13} aria-hidden="true" />{' '}
                  {busy === 'simulate_territory' ? 'Evaluating...' : 'Test Territory Routing'}
                </button>
              </div>
            </form>

            {simResult && (
              <div className="crm-subtle-banner" role="status">
                <div style={{ ...WRAP_ROW, flex: 1 }}>
                  {simResult.matched_rule ? (
                    <>
                      <span className="crm-pill crm-pill-ok">
                        Matched: {simResult.matched_rule.name} (P{simResult.matched_rule.priority})
                      </span>
                      {simResult.assign_owner_id && (
                        <span className="crm-pill crm-mono">Owner: {simResult.assign_owner_id}</span>
                      )}
                      {simResult.assign_team_id && (
                        <span className="crm-pill crm-pill-agent">Team: {teamNameById(simResult.assign_team_id)}</span>
                      )}
                      {simResult.next_round_robin_cursor !== null && (
                        <span className="crm-pill crm-num">Next cursor: #{simResult.next_round_robin_cursor}</span>
                      )}
                    </>
                  ) : (
                    <span className="crm-pill crm-pill-warn">No enabled territory rule matched this sample record.</span>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: SSO & SCIM 2.0 */}
      {activeTab === 'sso_scim' && (
        <div className="crm-section">
          {/* SAML / OIDC SSO Providers */}
          <div style={ROW}>
            <div style={SPREAD_ROW}>
              <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <Shield size={15} aria-hidden="true" /> SAML 2.0 &amp; OIDC SSO Providers
              </strong>
              <span className="crm-dim crm-num">{ssoProviders.length} configured</span>
            </div>

            <form onSubmit={createSsoProvider} className="crm-form-panel">
              <div className="crm-form-grid">
                <Field label="Slug" htmlFor="ea-sso-slug">
                  <input
                    id="ea-sso-slug"
                    className="crm-input crm-mono"
                    required
                    placeholder="okta-prod"
                    value={ssoDraft.slug}
                    onChange={(e) => setSsoDraft((prev) => ({ ...prev, slug: e.target.value }))}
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
                <Field label="Display Name" htmlFor="ea-sso-name">
                  <input
                    id="ea-sso-name"
                    className="crm-input"
                    required
                    placeholder="Okta Workforce SSO"
                    value={ssoDraft.display_name}
                    onChange={(e) => setSsoDraft((prev) => ({ ...prev, display_name: e.target.value }))}
                  />
                </Field>
                <Field label="Default Role" htmlFor="ea-sso-role">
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
              </div>

              <div className="crm-form-grid">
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
                <Field label="Verified Email Domains (comma-separated)" htmlFor="ea-sso-domains">
                  <input
                    id="ea-sso-domains"
                    className="crm-input crm-mono"
                    placeholder="acme.com, acme.io"
                    value={ssoDraft.domains}
                    onChange={(e) => setSsoDraft((prev) => ({ ...prev, domains: e.target.value }))}
                  />
                </Field>
              </div>

              <div className="crm-form-grid">
                {ssoDraft.protocol === 'oidc' ? (
                  <>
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
                  </>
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

              <div className="crm-form-footer">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '1rem' }}>
                  <label className="crm-checkbox-label">
                    <input
                      type="checkbox"
                      checked={ssoDraft.jit_provisioning}
                      onChange={(e) => setSsoDraft((prev) => ({ ...prev, jit_provisioning: e.target.checked }))}
                    />
                    JIT Provisioning
                  </label>
                  <label className="crm-checkbox-label">
                    <input
                      type="checkbox"
                      checked={ssoDraft.enabled}
                      onChange={(e) => setSsoDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
                    />
                    Enabled
                  </label>
                </div>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={busy !== null}>
                  {busy === 'create_sso' ? 'Saving...' : 'Save SSO Provider'}
                </button>
              </div>
            </form>

            {ssoProviders.length === 0 ? (
              <p className="crm-muted" style={{ margin: 0 }}>No SAML 2.0 or OIDC identity providers configured yet.</p>
            ) : (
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
                        {p.jit_provisioning && <span className="crm-pill">JIT</span>}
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
          </div>

          {/* SCIM 2.0 Provisioning Tokens */}
          <div style={ROW}>
            <div style={SPREAD_ROW}>
              <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <KeyRound size={15} aria-hidden="true" /> SCIM 2.0 Provisioning Tokens
              </strong>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                onClick={() => void copyText('scim_base', `${cleanApiBase}/v1/scim/v2`)}
              >
                {copiedKey === 'scim_base' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                {copiedKey === 'scim_base' ? 'Copied SCIM URL' : 'Copy SCIM Base URL'}
              </button>
            </div>
            <div className="crm-dim crm-mono" style={{ overflowWrap: 'anywhere' }}>
              SCIM Base URL: {cleanApiBase}/v1/scim/v2
            </div>

            {mintedToken && (
              <div
                className="crm-subtle-banner"
                role="status"
                style={{ borderColor: 'color-mix(in srgb, var(--ds-success) 35%, transparent)', alignItems: 'start' }}
              >
                <div style={{ display: 'grid', gap: '0.375rem', flex: '1 1 14rem', minWidth: 0 }}>
                  <strong style={{ fontSize: '0.8125rem' }}>
                    One-time SCIM token for {mintedToken.label} (copy now — shown once)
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
                    {copiedKey === 'minted_scim' ? 'Copied' : 'Copy Token'}
                  </button>
                  <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setMintedToken(null)}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={mintScimToken} className="crm-form-panel">
              <div className="crm-form-grid">
                <Field label="Token Label" htmlFor="ea-scim-label">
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
                  <span className="crm-form-label">Scopes</span>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem', minHeight: 'var(--crm-ctrl-md)' }}>
                    {SCIM_SCOPES.map((s) => (
                      <label key={s.id} className="crm-checkbox-label">
                        <input
                          type="checkbox"
                          checked={scimScopes.includes(s.id)}
                          onChange={() => toggleScimScope(s.id)}
                        />
                        <span className="crm-mono" style={{ fontSize: '0.75rem' }}>{s.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
              <div className="crm-form-footer">
                <span className="crm-dim">Select at least one directory scope. Raw tokens are shown once after minting.</span>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={busy !== null}>
                  <KeyRound size={13} aria-hidden="true" /> {busy === 'mint_scim' ? 'Minting...' : 'Mint SCIM Token'}
                </button>
              </div>
            </form>

            {scimTokens.length === 0 ? (
              <p className="crm-muted" style={{ margin: 0 }}>No SCIM provisioning tokens minted yet.</p>
            ) : (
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
          </div>

          {/* Provisioned SCIM Users */}
          <div style={ROW}>
            <div style={SPREAD_ROW}>
              <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <Users size={15} aria-hidden="true" /> Provisioned SCIM Users
              </strong>
              <span className="crm-dim crm-num">{scimUsers.length} users</span>
            </div>

            {scimUsers.length === 0 ? (
              <p className="crm-muted" style={{ margin: 0 }}>
                No SCIM-provisioned users synced yet. Point your IdP to <code className="crm-mono">/v1/scim/v2/Users</code>.
              </p>
            ) : (
              <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
                <table className="crm-table" aria-label="Provisioned SCIM users">
                  <thead>
                    <tr>
                      <th>User</th>
                      <th>Role</th>
                      <th>Status</th>
                      <th style={{ textAlign: 'right' }}>Groups</th>
                      <th style={{ textAlign: 'right' }}>Updated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scimUsers.map((u) => (
                      <tr key={u.id || u.user_name}>
                        <td>
                          <div style={{ display: 'grid', gap: '0.125rem' }}>
                            <strong style={{ fontSize: '0.8125rem' }}>{u.display_name}</strong>
                            <span className="crm-dim crm-mono">{u.email || u.user_name}</span>
                          </div>
                        </td>
                        <td>
                          <span className="crm-pill">{formatHumanLabel(u.role)}</span>
                        </td>
                        <td>
                          <span className={`crm-pill ${u.active ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                            <span className="crm-pill-dot" aria-hidden="true" />
                            {u.active ? 'Active' : 'Suspended'}
                          </span>
                        </td>
                        <td className="crm-num" style={{ textAlign: 'right', fontWeight: 500 }}>
                          {u.group_count.toLocaleString()}
                        </td>
                        <td
                          className="crm-dim crm-num"
                          style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                          title={u.updated_at || undefined}
                        >
                          {u.updated_at ? formatRelativeTime(u.updated_at) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: CONNECTOR CATALOG */}
      {activeTab === 'catalog' && (
        <div className="crm-section">
          <div style={SPREAD_ROW}>
            <p className="crm-muted" style={{ margin: 0 }}>
              Pre-built recipes for billing, engineering, messaging, CDP, support, and warehouse pipelines.
            </p>
            <span className="crm-dim crm-num">{catalog.length} connectors</span>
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
