'use client';

import { useSettingsReview } from './SettingsReview';
import { SettingsName, SettingsLoading } from './SettingsRows';
import { Dialog, DialogFooter, DialogContent, DialogTitle, DialogDescription, SidePanel } from '@archwayai/ui/ui';
import { Checkbox, Switch } from '@archwayai/ui/ui';
import { agentStep, toolNames, stepQuestion } from './agent-access';
import { PageActions } from '@archwayai/ui/frame';
import { Notice } from './Notice';
import { Badge, Disclosure, Button, Card, CardHeader, CardTitle, CardDescription, DataTable, EmptyState } from '@archwayai/ui/ui';
import { SectionTabs, SettingsPanel } from './Settings';
import { mayLeaveDraft, useDraftNavigation } from '@/lib/draft-navigation';

import { useEffect, useState, useRef } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Activity, Terminal } from 'lucide-react';
import { formatShortDate, formatHumanLabel } from '@/lib/format';
import { deliveryStatusLabel } from './delivery-status';
import { AgentEvalBenchPanel } from './AgentEvalBenchPanel';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { ImapCaldavConnectorCard } from './ImapCaldavConnectorCard';
import { MailboxBackfillAndDiagnosticCard } from './MailboxBackfillAndDiagnosticCard';
import { WarrantApprovalPanel } from './WarrantApprovalPanel';
import { CadenceApprovalPanel } from './CadenceApprovalPanel';
import type { AgentProposalRecord, LocalWarrantRecord, WarrantLedgerMode } from '@/lib/crm-api';

const AUTONOMY_RUNG_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'shadow_mode', label: 'Suggests only', hint: 'Shows what it would do. Changes nothing.' },
  { value: 'human_approved', label: 'Acts after a yes', hint: 'Puts each change on Today for a person to approve.' },
  { value: 'bounded_autonomous', label: 'Acts within limits', hint: 'Acts by itself inside the limits you set.' },
];
import { McpConnectorsSection } from './GovernancePoliciesPanel';
import { TranscriptConnectorsPanel } from './TranscriptConnectorsPanel';
import { DeliveryHealthPanel } from './DeliveryHealthPanel';
import { WorkerHealthCard } from './WorkerHealthCard';

const SlackConnectorPanel = dynamic(() => import('./SlackConnectorPanel').then((m) => m.SlackConnectorPanel), {
  ssr: false,
});
const EnrichmentProvidersPanel = dynamic(
  () => import('./EnrichmentProvidersPanel').then((m) => m.EnrichmentProvidersPanel),
  { ssr: false },
);
const EnterpriseAdminPanel = dynamic(() => import('./EnterpriseAdminPanel').then((m) => m.EnterpriseAdminPanel), {
  ssr: false,
});

function eventLabel(name: string) {
  const words = name.replace(/^crm_/, '').replaceAll('_', ' ');
  return words ? words[0]!.toUpperCase() + words.slice(1) : '—';
}

const agentPermissions: Record<string,string> = {
  crm_query_records:'Read companies, people and deals',
  crm_log_activity:'Write notes and log activity',
  crm_create_task:'Create tasks',
  crm_draft_inbox_copilot_reply:'Draft email',
  crm_advance_deal_stage:'Move deals',
  crm_create_quote:'Draft quotes',
};

interface AgentPrincipalRow {
  id: string;
  slug: string;
  display_name: string;
  role: string;
  agent_profile: string;
  key_prefix: string;
  autonomy_rung: 'shadow_mode' | 'human_approved' | 'bounded_autonomous';
  allowed_tools_json: string[];
  max_mutations_per_hour: number;
  accepted_decisions_count: number;
  declined_decisions_count: number;
  acceptance_rate_bps: number | null;
  graduation_eligible: boolean;
  status: 'active' | 'paused' | 'killed';
  killed_reason?: string | null;
  last_seen_at?: string | null;
}

interface WebhookSubRow {
  id: string;
  name: string;
  target_url: string;
  event_types_json: string[];
  status: string;
  max_retries: number;
  created_at: string;
}

interface WebhookDeliveryRow {
  id: string;
  subscription_name: string;
  event_name: string;
  status: string;
  http_status: number | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
}

interface PlaybookRunRow {
  id: string;
  playbook_slug: string;
  trigger_event_name: string;
  status: string;
  actions_executed_json: string[];
  started_at: string;
}

interface AgentLeaseRow {
  id: string;
  object_slug: string;
  record_id: string;
  holder_agent_slug: string;
  purpose: string;
  expires_at: string;
}

interface AgentRunRow {
  id: string;
  agent_slug: string;
  run_kind: string;
  status: string;
  object_slug: string | null;
  record_id: string | null;
  handoff_to_agent: string | null;
  summary: string;
  created_at: string;
}

interface IntegrationsSnapshot {
  oauth: {
    vault_configured: boolean;
    archway_connect_configured: boolean;
    providers: {
      google: { configured: boolean; redirect_uri: string | null };
      microsoft: { configured: boolean; redirect_uri: string | null; tenant_id: string };
    };
  };
  mail_transport: {
    provider: string;
    from: string;
    reply_to_domain: string;
    cloudflare_bcc_ready: boolean;
  };
  bindings: Array<{
    id: string;
    binding_ref: string;
    provider: 'google' | 'microsoft' | 'imap_smtp';
    account_email: string;
    scopes_json?: string[];
    status: 'active' | 'revoked' | 'error';
    token_expires_at: string | null;
    last_error: string | null;
  }>;
  mailboxes: Array<{
    id: string;
    email_address: string;
    provider: string;
    privacy_tier: string;
    status: string;
    sent_today?: number;
    daily_send_cap?: number;
    bcc_address?: string;
  }>;
  calendars: Array<{
    id: string;
    provider: string;
    calendar_email: string;
    timezone: string;
    status: string;
    connect_binding_ref?: string | null;
  }>;
}

export function deliveryReason(message: unknown, validationHelp?: string) {
  if (typeof message !== 'string' || !message.trim()) {
    return validationHelp ?? 'The server refused the request.';
  }
  if (/^\s*[\[{]/.test(message)) {
    return validationHelp ?? 'The server refused the request. Check the delivery details.';
  }
  return message
    .replace(/https?:\/\/\S+/gi, '[address hidden]')
    .replace(/\b(?:bearer|(?:signing[_ -]?)?secret|password|authorization|token|api[_ -]?key|signature)\b["']?\s*[:=][^\r\n]+/gi, '[credential hidden]')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, '[credential hidden]')
    .replace(/[A-Za-z0-9_-]{28,}/g, '[hidden]');
}

function keptDecisions(agent: AgentPrincipalRow) {
  const { accepted_decisions_count: kept, declined_decisions_count: declined } = agent;
  if (!Number.isSafeInteger(kept) || !Number.isSafeInteger(declined) || kept < 0 || declined < 0) return 'Unavailable';
  return kept + declined ? kept + ' of ' + (kept + declined) : 'Not tested';
}

function agentTime(value: string, note = false) {
  const date = new Date(value);
  const today = new Date();
  const time = date.toLocaleTimeString('en-GB', {hour:'numeric', minute:'2-digit'});
  if (date.toDateString() === today.toDateString()) return note ? 'Today, ' + time : time;
  today.setDate(today.getDate() - 1);
  if (note && date.toDateString() === today.toDateString()) return 'Yesterday';
  return date.toLocaleString('en-GB', {day:'numeric',month:'short',hour:'numeric',minute:'2-digit'});
}

export function selectInlineDiagnosticMailboxes<
  T extends { id: string; status: string; provider: string },
>(mailboxes: readonly T[], managedMailboxIds: ReadonlySet<string>): T[] {
  return mailboxes.filter(
    (m) => m.status === 'active' && m.provider !== 'bcc' && !managedMailboxIds.has(m.id),
  );
}

export function GovernanceView({
  apiBaseUrl = 'http://127.0.0.1:4201',
  initialData = null,
  section = 'agents',
  initialView,
  initialWarrants,
  focusedWarrantId,
  focusedWarrant = null,
  focusedWarrantNotFound = false,
  warrantMode,
  warrantError,
  initialProposals,
  focusedProposalId,
  initialNowMs,
}: {
  apiBaseUrl?: string;
  section?: string;
  initialView?: string;
  initialData?: Record<string, unknown> | null;
  initialWarrants?: LocalWarrantRecord[];
  focusedWarrantId?: string;
  focusedWarrant?: LocalWarrantRecord | null;
  focusedWarrantNotFound?: boolean;
  warrantMode?: WarrantLedgerMode;
  warrantError?: string;
  initialProposals?: AgentProposalRecord[];
  focusedProposalId?: string;
  initialNowMs?: number;
}) {
  const hasInitial = Boolean(initialData?.ok && Array.isArray(initialData.principals));
  const initIntegrations =
    hasInitial && (initialData?.integrations as IntegrationsSnapshot | null | undefined)?.oauth
      ? (initialData!.integrations as IntegrationsSnapshot)
      : null;

  const [principals, setPrincipals] = useState<AgentPrincipalRow[]>(
    hasInitial ? (initialData!.principals as AgentPrincipalRow[]) : [],
  );
  const [webhooks, setWebhooks] = useState<WebhookSubRow[]>(
    hasInitial && Array.isArray(initialData!.subscriptions) ? (initialData!.subscriptions as WebhookSubRow[]) : [],
  );
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRow[]>(
    hasInitial && Array.isArray(initialData!.deliveries) ? (initialData!.deliveries as WebhookDeliveryRow[]) : [],
  );
  const [playbookRuns, setPlaybookRuns] = useState<PlaybookRunRow[]>(
    hasInitial && Array.isArray(initialData!.runs) ? (initialData!.runs as PlaybookRunRow[]) : [],
  );
  const [leases, setLeases] = useState<AgentLeaseRow[]>(
    hasInitial && Array.isArray(initialData!.leases) ? (initialData!.leases as AgentLeaseRow[]) : [],
  );
  const [agentRuns, setAgentRuns] = useState<AgentRunRow[]>(
    hasInitial && Array.isArray(initialData!.agent_runs) ? (initialData!.agent_runs as AgentRunRow[]) : [],
  );
  const [integrations, setIntegrations] = useState<IntegrationsSnapshot | null>(initIntegrations);
  const [bccEmail, setBccEmail] = useState('');
  const [copiedBccId, setCopiedBccId] = useState<string | null>(null);
  const { review, dialog } = useSettingsReview();
  const [loading, setLoading] = useState(!hasInitial);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);

  const [agentSlug, setAgentSlug] = useState('');
  const [agentName, setAgentName] = useState('');
  const [agentRung, setAgentRung] = useState<'shadow_mode' | 'human_approved' | 'bounded_autonomous'>('shadow_mode');
  const [keyAccess,setKeyAccess] = useState("");
  const [keyOwner,setKeyOwner] = useState('');
  const [mintedKey, setMintedKey] = useState<string | null>(null);
  const [agentTools, setAgentTools] = useState('');
  const selectedTools = agentTools.split(/[\s,]+/).filter(Boolean);
  const [connectClient, setConnectClient] = useState<'mcp' | 'grok' | 'eve' | 'stdio' | 'estate'>('mcp');
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const [whName, setWhName] = useState('');
  const [whUrl, setWhUrl] = useState('');
  const [whEvents, setWhEvents] = useState('*');
  const [destinationName, setDestinationName] = useState('');
  const [mintedWhSecret, setMintedWhSecret] = useState<string | null>(null);
  const [bootExtra, setBootExtra] = useState<{
    loaded: boolean;
    worker_status?: Record<string, unknown> | null;
    governance_policy?: Record<string, unknown> | null;
    agent_settings?: Record<string, unknown> | null;
    mcp_connectors?: Record<string, unknown> | null;
    deleted_items?: Record<string, unknown> | null;
    transcript_config?: Record<string, unknown> | null;
    eval_runs?: Array<Record<string, unknown>> | null;
  }>(() =>
    hasInitial
      ? {
          loaded: true,
          worker_status: (initialData?.worker_status as Record<string, unknown> | null | undefined) ?? null,
          governance_policy: (initialData?.governance_policy as Record<string, unknown> | null | undefined) ?? null,
          agent_settings: (initialData?.agent_settings as Record<string, unknown> | null | undefined) ?? null,
          mcp_connectors: (initialData?.mcp_connectors as Record<string, unknown> | null | undefined) ?? null,
          deleted_items: (initialData?.deleted_items as Record<string, unknown> | null | undefined) ?? null,
          transcript_config: (initialData?.transcript_config as Record<string, unknown> | null | undefined) ?? null,
          eval_runs: Array.isArray(initialData?.eval_runs)
            ? (initialData!.eval_runs as Array<Record<string, unknown>>)
            : null,
        }
      : { loaded: false },
  );

  const searchParams = useSearchParams();
  const urlSection = searchParams?.get('section') ?? searchParams?.get('tab');
  const urlConnected = searchParams?.get('connected');
  const urlOauthError = searchParams?.get('oauth_error');
  const urlWarrant = searchParams?.get('warrant')?.trim() || undefined;
  const urlProposal = searchParams?.get('proposal')?.trim() || undefined;
  const effectiveFocusedWarrantId = urlWarrant ?? focusedWarrantId;
  const effectiveFocusedProposalId = urlProposal ?? focusedProposalId;
  const effectiveSection =
    urlConnected || urlOauthError
      ? 'connectors'
      : urlSection || (effectiveFocusedWarrantId || effectiveFocusedProposalId ? 'agents' : section);
  const govSection =
    effectiveSection === 'runtime'
      ? 'runtime'
      : effectiveSection === 'mailboxes' || effectiveSection === 'connectors'
        ? 'connectors'
        : 'agents';
  const showWarrantInbox = Boolean(
    effectiveFocusedWarrantId || warrantMode !== undefined || initialWarrants !== undefined,
  );
  const services = ['Mail and calendar', 'Slack', 'Call transcripts', 'Company details', 'Other tools'];
  const development = ['Event deliveries', 'Agents at work'];
  const tabs = govSection === 'connectors' ? services : development;
  const urlView = searchParams?.get('view') ?? initialView;
  const [view, setView] = useState(urlView && tabs.includes(urlView) ? urlView : tabs[0]!);
  useEffect(() => {
    const allowed = govSection === 'connectors' ? services : development;
    if (urlView && allowed.includes(urlView)) {
      setView(urlView);
    } else if (!allowed.includes(view)) {
      setView(allowed[0]!);
    }
  }, [govSection, urlView]);
  const [panel, setPanel] = useState<'agent' | 'mail' | 'copy' | 'hook' | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  function agentCount(rung: string) {
    const count = principals.filter(agent => agent.status !== 'killed' && agent.autonomy_rung === rung).length;
    return count === 1 ? '1 agent' : count + ' agents';
  }
  const selected = principals.find((a) => a.id === selectedId);
  const [access, setAccess] = useState<Pick<AgentPrincipalRow, 'autonomy_rung'|'allowed_tools_json'> | null>(null);
  const accessDirty = !!selected && !!access && (access.autonomy_rung !== selected.autonomy_rung ||
    JSON.stringify(access.allowed_tools_json)!==JSON.stringify(selected.allowed_tools_json));
  useDraftNavigation(accessDirty);
  const saveAccess = async () => {
    if (!selected || !access || !accessDirty || busy || selected.status==='killed') return;
    const tools = access.allowed_tools_json;
    if (!await review('Save changes')([
      'Change access for ' + selected.display_name + '?',
      'On its own · '+agentStep(access.autonomy_rung),
      'May do · '+toolNames(tools),
      'Changes per hour · '+(selected.max_mutations_per_hour ?? 'Not known'),
      access.autonomy_rung==='bounded_autonomous' && 'This agent may act without asking within CRM rules.',
      ...tools,
    ].filter(Boolean).join('\n'))) return;
    setBusy(true);
    setBanner(null);
    try {
      const response=await fetch('/api/crm/agents/principals/'+encodeURIComponent(selected.id), {
        method:'PATCH', headers:{'content-type':'application/json'},
        body:JSON.stringify({autonomy_rung:access.autonomy_rung,allowed_tools:tools}),
      });
      const result=await response.json();
      const updated: AgentPrincipalRow | undefined = result.principal;
      if (!response.ok || !result.ok || !updated || updated.id!==selected.id ||
          updated.autonomy_rung!==access.autonomy_rung || !Array.isArray(updated.allowed_tools_json) ||
          JSON.stringify([...updated.allowed_tools_json].sort())!==JSON.stringify([...tools].sort())) {
        setBanner({tone:'err',text:result.error?.message || 'Access was not confirmed. Refresh before trying again.'});
        return;
      }
      setPrincipals(rows=>rows.map(row=>row.id===updated.id ? updated : row));
      setSelectedId(null);
      setBanner({tone:'ok',text:'Saved access for '+updated.display_name+'.'});
    } catch {
      setBanner({tone:'err',text:'Could not confirm the result. Refresh before trying again.'});
    } finally { setBusy(false); }
  };
  const revokeTrigger = useRef<HTMLButtonElement | null>(null);
  const [revoke, setRevoke] = useState(false);
  const statusLabel = (status: string) =>
    status === 'active' ? 'On' : status === 'killed' ? 'Revoked' : formatHumanLabel(status, 'Unknown');
  const resetAgent = () => {
    setPanel(null);
    setAgentSlug('');
    setAgentName('');
    setAgentTools('');
    setAgentRung('shadow_mode');
    setBanner(null);
  };
  const [failure, setFailure] = useState(false);
  useDraftNavigation(!!bccEmail && !panel);
  const agentNameFor = (slug: string) =>
    principals.find((p) => p.slug === slug)?.display_name || formatHumanLabel(slug);
  const loadAll = async () => {
    setLoading(true);
    setFailure(false);
    try {
      const bootRes = await fetch('/api/crm/governance/bootstrap')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (bootRes?.ok && Array.isArray(bootRes.principals)) {
        setPrincipals(bootRes.principals);
        if (Array.isArray(bootRes.subscriptions)) setWebhooks(bootRes.subscriptions);
        if (Array.isArray(bootRes.deliveries)) setDeliveries(bootRes.deliveries);
        if (Array.isArray(bootRes.runs)) setPlaybookRuns(bootRes.runs);
        if (Array.isArray(bootRes.leases)) setLeases(bootRes.leases);
        if (Array.isArray(bootRes.agent_runs)) setAgentRuns(bootRes.agent_runs);
        if (bootRes.integrations?.oauth) setIntegrations(bootRes.integrations as IntegrationsSnapshot);
        setBootExtra({
          loaded: true,
          worker_status: bootRes.worker_status ?? null,
          governance_policy: bootRes.governance_policy ?? null,
          agent_settings: bootRes.agent_settings ?? null,
          mcp_connectors: bootRes.mcp_connectors ?? null,
          deleted_items: bootRes.deleted_items ?? null,
          transcript_config: bootRes.transcript_config ?? null,
          eval_runs: Array.isArray(bootRes.eval_runs) ? bootRes.eval_runs : null,
        });
        return;
      }
      setBootExtra({ loaded: true });
      const [pRes, wRes, dRes, pbRes, lRes, rRes, iRes] = await Promise.all([
        fetch('/api/crm/agents/principals')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/webhooks')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/webhooks/deliveries?limit=20')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/playbooks')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/agents/leases')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/agents/runs?limit=20')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/integrations/status')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      if (!pRes?.ok || !Array.isArray(pRes.principals) || !iRes?.ok || !wRes?.ok || !dRes?.ok || !lRes?.ok || !rRes?.ok) setFailure(true);
      if (pRes?.ok && Array.isArray(pRes.principals)) setPrincipals(pRes.principals);
      if (wRes?.ok && Array.isArray(wRes.subscriptions)) setWebhooks(wRes.subscriptions);
      if (dRes?.ok && Array.isArray(dRes.deliveries)) setDeliveries(dRes.deliveries);
      if (pbRes?.ok && Array.isArray(pbRes.runs)) setPlaybookRuns(pbRes.runs);
      if (lRes?.ok && Array.isArray(lRes.leases)) setLeases(lRes.leases);
      if (rRes?.ok && Array.isArray(rRes.runs)) setAgentRuns(rRes.runs);
      if (iRes?.ok && iRes.oauth) setIntegrations(iRes as IntegrationsSnapshot);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!hasInitial) {
      void loadAll();
    }
    if (typeof window !== 'undefined') {
      const qs = new URLSearchParams(window.location.search);

      const connected = qs.get('connected');
      const oauthErr = qs.get('oauth_error');
      if (connected) setBanner({ tone: 'warn', text: 'Sign-in returned. Check the account below.' });
      if (oauthErr) setBanner({ tone: 'err', text: 'Sign-in did not finish. Try connecting again.' });
    }
  }, []);

  const handleStartOAuth = async (provider: 'google' | 'microsoft') => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch(`/api/crm/oauth/${provider}/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope_preset: 'mail_and_calendar',
          privacy_tier: oauthPrivacyTier,
          login_hint: workEmail.trim() || undefined,
          return_to: '/governance',
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        authorize_url?: string;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.authorize_url) {
        setBanner({
          tone: 'warn',
          text:
            json.error?.message ??
            `Configure ${provider === 'google' ? 'Google' : 'Microsoft'} OAuth client credentials on crm-api to connect.`,
        });
        return;
      }
      window.location.href = json.authorize_url;
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeBinding = async (bindingRef: string) => {
    const binding = integrations?.bindings.find(b=>b.binding_ref===bindingRef);
    if (!await review('Disconnect account')([
      'Disconnect '+(binding?.account_email || 'this account')+'?',
      'CRM will pause its mailbox and calendar. Check which booking links rely on this calendar.',
      'Connected account · '+(binding?.account_email || 'Not known'),
      'Provider · '+(binding ? provider(binding.provider) : 'Not known'),
    ].join('\n'))) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch('/api/crm/oauth/bindings/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ binding_ref: bindingRef }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setBanner({ tone: 'err', text: json.error?.message ?? 'Could not revoke OAuth binding.' });
        return;
      }
      setBanner({ tone: 'ok', text: 'Disconnected the account and paused its mailbox and calendar.' });
      await loadAll();
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const handleAddBccMailbox = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bccEmail.trim()) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch('/api/crm/mailboxes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email_address: bccEmail.trim(),
          provider: 'bcc',
          privacy_tier: 'metadata_only',
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        mailbox?: IntegrationsSnapshot['mailboxes'][number];
        bcc_address?: string;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setBanner({ tone: 'err', text: json.error?.message ?? 'Could not create BCC mailbox.' });
        return;
      }
      setBccEmail('');
      setPanel(null);
      setSelectedAccount(bccEmail.trim().toLowerCase());
      setBanner({ tone: 'ok', text: `Private copy address ready for ${bccEmail.trim()}.` });
      if (json.mailbox && integrations) {
        setIntegrations({
          ...integrations,
          mailboxes: [
            { ...json.mailbox, bcc_address: json.bcc_address ?? json.mailbox.bcc_address },
            ...integrations.mailboxes.filter((m) => m.id !== json.mailbox!.id),
          ],
        });
      } else {
        await loadAll();
      }
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncMailbox = async (mailboxId: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch(`/api/crm/mailboxes/${encodeURIComponent(mailboxId)}/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as { ok?: boolean; syncedCount?: number; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setBanner({ tone: 'warn', text: json.error?.message ?? 'Mailbox sync failed.' });
        return;
      }
      setBanner({
        tone: 'ok',
        text: json.syncedCount == null ? 'Sync finished.' : 'New messages synced · ' + json.syncedCount,
      });
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const handleMintAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!agentSlug.trim() || !agentName.trim()) {
      setBanner({ tone: 'err', text: 'Enter a name and a short name.' });
      return;
    }
    if (
      agentRung === 'bounded_autonomous' &&
      !await review('Create agent')(stepQuestion(agentName, agentRung, selectedTools))
    )
      return;
    setBusy(true);
    setMintedKey(null);
    setBanner(null);
    const allowedTools = selectedTools;
    try {
      const res = await fetch('/api/crm/agents/principals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: agentSlug.trim().toLowerCase(),
          display_name: agentName.trim(),
          autonomy_rung: agentRung,
          role: 'rep',
          allowed_tools: allowedTools,
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        principal?: AgentPrincipalRow;
        api_key?: string;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setBanner({ tone: 'err', text: json.error?.message ?? 'Could not mint agent principal.' });
        return;
      }
      if (json.principal) setPrincipals((prev) => [json.principal!, ...prev]);
      if (json.api_key) { setKeyAccess(agentStep(json.principal?.autonomy_rung || agentRung)); setKeyOwner(json.principal?.display_name || agentName); setMintedKey(json.api_key); }
      resetAgent();
      setBanner(json.api_key ? null : { tone: 'warn', text: 'Agent created. No key was returned.' });
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePrincipalStatus = async (p: AgentPrincipalRow, nextStatus: 'active' | 'paused' | 'killed') => {
    if (p.status==='killed') return;
    setBusy(true);
    try {
      const res = await fetch(`/api/crm/agents/principals/${encodeURIComponent(p.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      const json = (await res.json()) as { ok?: boolean; principal?: AgentPrincipalRow };
      if (!res.ok || !json.ok || json.principal?.id !== p.id || json.principal.status !== nextStatus) {
        setSelectedId(null);
        setBanner({ tone: 'err', text: 'Access was not confirmed. Refresh before trying again.' });
        return;
      }
      if (json.principal) {
        setPrincipals((prev) => prev.map((row) => (row.id === p.id ? json.principal! : row)));
      }
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const handleKillAllAgents = async () => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch('/api/crm/agents/kill-switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Operator triggered emergency kill switch from Governance UI' }),
      });
      const json = (await res.json()) as { ok?: boolean; killed_count?: number; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setBanner({ tone: 'err', text: json.error?.message ?? 'Could not revoke access.' });
        return;
      }
      setBanner({ tone: 'warn', text: `Agents revoked in CRM · ${json.killed_count ?? 'count unavailable'}` });
      await loadAll();
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!whName.trim() || !whUrl.trim()) return;
    const scope = whEvents.split(',').map(event => event.trim()).filter(Boolean);
    const description = !scope.length || scope.includes('*') ? 'all events' :
      scope.map(event => formatHumanLabel(event.replace(/^crm_/, ''))).join(', ');
    if (!await review('Add web address')('Start sending ' + description + ' to ' + whName + '?\n' + whUrl.trim())) return;
    setBusy(true);
    setMintedWhSecret(null);
    setBanner(null);
    try {
      const eventTypes = whEvents
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await fetch('/api/crm/webhooks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: whName.trim(),
          target_url: whUrl.trim(),
          event_types: eventTypes.length > 0 ? eventTypes : ['*'],
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        subscription?: WebhookSubRow;
        signing_secret?: string;
        error?: { code?: string; message?: string };
      };
      if (!res.ok || !json.ok) {
        const validationHelp = 'Enter a full https:// address and check the event names.';
        setBanner({
          tone: 'err',
          text: json.error?.code === 'INVALID_REQUEST'
            ? validationHelp
            : deliveryReason(json.error?.message, validationHelp),
        });
        return;
      }
      if (json.subscription) setWebhooks((prev) => [json.subscription!, ...prev]);
      if (json.signing_secret) { setDestinationName(whName); setMintedWhSecret(json.signing_secret); }
      setPanel(null);
      setWhEvents('*');
      setWhName('');
      setWhUrl('');
      setBanner(json.signing_secret ? null : { tone: 'warn', text: 'Event destination created. No signing secret was returned.' });
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const removeDestination = async (subscription: WebhookSubRow) => {
    let host = 'Not known';
    try { host = new URL(subscription.target_url).hostname; } catch { /* The name still identifies the destination. */ }
    if (!await review('Remove', true)([
      'Remove ' + subscription.name + '?',
      'Destination · ' + host,
      'This deletes the alert. Its events will stop going to this address. Only admins can remove it.',
    ].join('\n'))) return;
    setBusy(true);
    try {
      const response = await fetch('/api/crm/webhooks/' + encodeURIComponent(subscription.id), { method: 'DELETE' });
      const result = await response.json();
      if (response.ok && result?.ok) {
        setWebhooks(rows => rows.filter(row => row.id !== subscription.id));
        setBanner({tone: 'ok', text: 'Removed ' + subscription.name + '.'});
      } else {
        setBanner({tone: 'err', text: response.status === 403 ? 'Only admins can remove alerts.' : 'Could not remove this alert. Check the list before trying again.'});
      }
    } catch {
      setBanner({tone: 'err', text: 'Removal unconfirmed. Refresh before trying again.'});
    } finally {
      setBusy(false);
    }
  };

  const handleReplayDelivery = async (deliveryId: string) => {
    const delivery = deliveries.find(d => d.id === deliveryId);
    if (!delivery) return;
    const targets = webhooks.filter(w => w.name === delivery.subscription_name);
    let address = 'Address unavailable';
    if (targets.length === 1) {
      try { address = new URL(targets[0]!.target_url).hostname; } catch { /* Keep the destination name. */ }
    }
    if (!await review('Review send again', false, true)('Event delivery', <>
      <label className="crm-form-field"><span className="crm-form-label">Name</span><input className="crm-input" readOnly value={delivery.subscription_name}/></label>
      <label className="crm-form-field"><span className="crm-form-label">Destination</span><input className="crm-input" readOnly value={address}/></label>
      <label className="crm-form-field"><span className="crm-form-label crm-setting-label">Events</span><input className="crm-input" readOnly value={eventLabel(delivery.event_name)}/></label>
      {delivery.status === 'failed'
        ? <Notice error title="The last delivery failed.">{delivery.last_error && deliveryReason(delivery.last_error)}</Notice>
        : <span>{deliveryStatusLabel(delivery.status)} {delivery.last_error && deliveryReason(delivery.last_error)}</span>}
      <p>A second delivery can reach the same address. Check the destination before trying again. It may already have arrived. This can cause a duplicate.</p>
      <Disclosure summary="For developers">HTTP status · {delivery.http_status ?? 'Not known'}</Disclosure>
      <p className="crm-dim">The signing key appears once, when the destination is created.</p>
    </>)) return;
    if (!await review('Send again')('Send this event again?\nDestination · '+delivery.subscription_name+' · '+address+'\nIt may already have arrived. This can cause a duplicate.')) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/crm/webhooks/deliveries/${encodeURIComponent(deliveryId)}/replay`, {
        method: 'POST',
      });
      const result=await res.json().catch(()=>null);
      if (res.ok && result?.ok) await loadAll();
      else setBanner({ tone: 'err', text: deliveryReason(result?.error?.message) });
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const [holdNames, setHoldNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (govSection !== 'runtime' || view !== 'Agents at work') return;
    const controller = new AbortController();
    setHoldNames({});
    for (const slug of new Set(leases.map(lease => lease.object_slug))) {
      const values = leases.filter(lease => lease.object_slug === slug).map(lease => lease.record_id);
      void fetch('/api/crm/objects/' + encodeURIComponent(slug) + '/query', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filter: { op: 'in', field: 'id', values }, limit: values.length }),
      }).then(async response => {
        if (!response.ok) return;
        const data = await response.json();
        if (!data.ok || !Array.isArray(data.rows) || controller.signal.aborted) return;
        const names: Record<string, string> = {};
        for (const row of data.rows) {
          if (!values.includes(row.id)) continue;
          const name = row.name || row.title || [row.first_name, row.last_name].filter(Boolean).join(' ');
          if (typeof name === 'string' && name.trim()) names[slug + '/' + row.id] = name;
        }
        setHoldNames(previous => ({ ...previous, ...names }));
      }).catch(() => {}); // The record may be outside this operator’s access.
    }
    return () => controller.abort();
  }, [govSection, view, leases]);

  const holdName = (lease: AgentLeaseRow) => holdNames[lease.object_slug + '/' + lease.record_id];

  const handleReleaseLease = async (lease: AgentLeaseRow) => {
    const holder = agentNameFor(lease.holder_agent_slug);
    if (!await review('Release hold')([
      'Release '+holder+'’s hold?',
      holder+' may still be working on '+(holdName(lease) || 'this record')+'. Releasing the hold allows another agent to work on this record.',
      'Record · '+(holdName(lease) || 'Not known')+' · '+formatHumanLabel(lease.object_slug),
      'Held until · '+new Date(lease.expires_at).toLocaleString('en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}),
      'Purpose · '+lease.purpose,
    ].join('\n'))) return;
    setBusy(true);
    try {
      const res = await fetch(
        `/api/crm/agents/leases/${encodeURIComponent(lease.object_slug)}/${encodeURIComponent(lease.record_id)}`,
        { method: 'DELETE' },
      );
      const outcome = await res.json().catch(() => null);
      if (res.ok && outcome?.ok && outcome.released === true) {
        setLeases(prev => prev.filter(l => l.id !== lease.id));
        setBanner({ tone: 'ok', text: 'Released ' + lease.purpose + ' held by ' + agentNameFor(lease.holder_agent_slug) + '.' });
      } else {
        await loadAll();
        setBanner({ tone: 'err', text: outcome?.error?.message || 'The hold changed. Check the refreshed record before trying again.' });
      }
    } catch {
      setBanner({ tone: 'err', text: 'Could not confirm the result. Refresh before trying again.' });
    } finally {
      setBusy(false);
    }
  };

  const tokenPlaceholder = '$ARCHWAY_CRM_AGENT_KEY';
  const connectSnippet =
    connectClient === 'mcp'
      ? JSON.stringify(
          {
            mcpServers: {
              'archway-crm': {
                transport: 'streamable-http',
                url: `${apiBaseUrl}/v1/mcp`,
                headers: {
                  Authorization: `Bearer ${tokenPlaceholder}`,
                },
              },
            },
          },
          null,
          2,
        )
      : connectClient === 'grok'
        ? [
            `# 1. Discover Agent Card, OpenAPI 3.1, and llms.txt (zero auth required)`,
            `curl -s ${apiBaseUrl}/v1/llms.txt`,
            `curl -s ${apiBaseUrl}/v1/agent-card.json`,
            ``,
            `# 2. Token-efficient compact query with scoped agent key`,
            `curl -X POST ${apiBaseUrl}/v1/objects/deal/query \\`,
            `  -H "Authorization: Bearer ${tokenPlaceholder}" \\`,
            `  -H "Content-Type: application/json" \\`,
            `  -d '{"compact":true,"limit":25}'`,
            ``,
            `# 3. Writes go through MCP, and only for tools named in allowed_tools`,
            `curl -X POST ${apiBaseUrl}/v1/mcp \\`,
            `  -H "Authorization: Bearer ${tokenPlaceholder}" \\`,
            `  -H "Content-Type: application/json" \\`,
            `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"crm_create_record","arguments":{"object":"person","data":{"first_name":"Maya","last_name":"Chen","primary_email_norm":"maya@example.com"}}}}'`,
          ].join('\n')
        : connectClient === 'eve'
          ? JSON.stringify(
              {
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                  name: 'crm_queue_proposal',
                  arguments: {
                    kind: 'quote_revision',
                    risk: 'standard',
                    object_slug: 'deal',
                    record_id: '<deal_uuid>',
                    headline: 'Propose Net-30 terms and 5% annual volume tier',
                    rationale: 'Buyer confirmed budget in email thread; queued for operator review on /today.',
                  },
                },
              },
              null,
              2,
            )
          : connectClient === 'stdio'
            ? [
                `# Local MCP stdio bridge (Claude Desktop, local OpenClaw, Hermes CLI)`,
                `archway-crm mcp-stdio --api-url ${apiBaseUrl} --token ${tokenPlaceholder}`,
                ``,
                `// TypeScript SDK (@archwayai/crm-sdk) with auto Idempotency-Key retries`,
                `import { createCrmClient } from '@archwayai/crm-sdk';`,
                `const crm = createCrmClient({ baseUrl: '${apiBaseUrl}', token: '${tokenPlaceholder}' });`,
                `await crm.claimLease({ object_slug: 'deal', record_id: '<deal_uuid>', purpose: 'quote_draft' });`,
              ].join('\n')
            : JSON.stringify(
                {
                  appSlug: 'crm',
                  mcpUrl: `${apiBaseUrl}/v1/mcp`,
                  agentCardUrl: `${apiBaseUrl}/v1/agent-card.json`,
                  openapiUrl: `${apiBaseUrl}/v1/openapi.json`,
                  auth: 'archway_console_oidc_jwt_v1',
                  governance: 'archway_action_ledger_v2',
                },
                null,
                2,
              );

  const handleCopyConnect = async () => {
    try {
      await navigator.clipboard.writeText(connectSnippet);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 1600);
    } catch {
      setBanner({ tone: 'warn', text: 'Clipboard unavailable; copy the snippet text directly.' });
    }
  };

  const clearPanel = () => {
    setPanel(null);
    setWhName('');
    setWhUrl('');
    setWhEvents('*');
    setBanner(null);
  };
  const developer = govSection === 'runtime';
  type Account = {
    address:string;
    mail:IntegrationsSnapshot['mailboxes'];
    calendars:IntegrationsSnapshot['calendars'];
    bindings:IntegrationsSnapshot['bindings'];
  };
  const accounts = new Map<string,Account>();
  function account(address:string, fallback:string) {
    const key = address?.trim().toLowerCase() || fallback;
    const row = accounts.get(key) ?? {address:address || 'Address unavailable',mail:[],calendars:[],bindings:[]};
    accounts.set(key,row);
    return row;
  }
  for (const m of integrations?.mailboxes ?? []) account(m.email_address,m.id).mail.push(m);
  for (const b of integrations?.bindings ?? []) account(b.account_email,b.id).bindings.push(b);
  for (const c of integrations?.calendars ?? []) account(c.calendar_email,c.id).calendars.push(c);
  const [selectedAccount,setSelectedAccount] = useState<string|null>(null);
  const [service, setService] = useState<'google' | 'microsoft' | null>(null);
  const [workEmail, setWorkEmail] = useState('');
  const [oauthPrivacyTier, setOauthPrivacyTier] = useState<'subject_and_metadata' | 'full_content' | 'metadata_only'>('subject_and_metadata');
  const managed = selectedAccount ? accounts.get(selectedAccount) : undefined;
  const bindingNeedsM365Reconsent = (b: IntegrationsSnapshot['bindings'][number]) => {
    if (b.provider !== 'microsoft' || b.status !== 'active') return false;
    if (!Array.isArray(b.scopes_json) || b.scopes_json.length === 0) return false;
    const normalized = new Set(
      b.scopes_json.map((s) =>
        String(s).trim().replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase(),
      ),
    );
    return !normalized.has('mail.readwrite') || !normalized.has('mail.send');
  };
  const privacy = (tier:string) => tier==='metadata_only'?'Headers and timestamps only':
    tier==='subject_and_metadata'?'Subject and headers (threaded replies, no body)':tier==='full_content'?'Full message content':formatHumanLabel(tier,'Not known');
  const provider = (name: string) =>
    name === 'local' ? 'CRM calendar' : name === 'bcc' ? 'Private copy' : name === 'imap_smtp' || name === 'imap' ? 'IMAP and SMTP' : name === 'google' ? 'Google Workspace' : name === 'microsoft' ? 'Microsoft 365' : formatHumanLabel(name);
  return (
    <div className="crm-setting-stack">
      {dialog}
      {govSection !== 'agents' && (
        <>
          {view !== services[1] && view !== services[3] && view !== services[4] && (
            <PageActions title={developer ? 'Developers' : 'Mail and services'}>
              {developer && view === development[0] ? (
                <Button
                  variant={panel ? 'secondary' : 'ink'}
                  disabled={!!panel || !!mintedWhSecret}
                  onClick={() => {
                    setBanner(null);
                    setPanel('hook');
                  }}
                >
                  Add a web address
                </Button>
              ) : null}
            </PageActions>
          )}
          <SectionTabs
            label={developer ? 'Developers' : 'Mail and services'}
            value={view}
            items={developer ? development : services}
            select={(next) => {
              setView(next);
              clearPanel();
              setBccEmail('');
              setMintedWhSecret(null);
            }}
          />
        </>
      )}
      {loading && <SettingsLoading label="Settings" />}
      {failure && (
        <p role="alert">
          Could not read all settings.{' '}
          <Button variant="secondary" onClick={() => void loadAll()}>
            Try again
          </Button>
        </p>
      )}
      {!panel && !mintedWhSecret && !mintedKey && banner && (
        <div
          className={
            banner.tone === 'err'
              ? 'crm-gate-callout'
              : banner.tone === 'warn'
                ? 'crm-approval-callout'
                : 'crm-subtle-banner'
          }
          role="status"
        >
          <span>{banner.text}</span>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      {govSection === 'agents' && (
        <>
          {testing ? (
            <>
              <AgentEvalBenchPanel
                agents={principals}
                initialAgent={testing}
                accessBusy={busy}
                onResume={id=>{
                  const target=principals.find(p=>p.id===id && p.status==='paused');
                  if(target) void handleTogglePrincipalStatus(target,'active');
                }}
                onAgentUpdated={() => void loadAll()}
                initialRuns={
                  bootExtra.eval_runs as NonNullable<Parameters<typeof AgentEvalBenchPanel>[0]>['initialRuns']
                }
                deferLoad={!bootExtra.loaded}
              />
            </>
          ) : (
            <>
              <PageActions title="Agents">
                <Button
                  variant="ink"
                  disabled={busy || !!panel || !!mintedKey || !!selected}
                  onClick={() => {
                    setBanner(null);
                    setPanel('agent');
                  }}
                >
                  New agent
                </Button>
              </PageActions>
              {showWarrantInbox && (
                <WarrantApprovalPanel
                  initialWarrants={initialWarrants}
                  focusedWarrantId={effectiveFocusedWarrantId}
                  focusedWarrant={focusedWarrant}
                  focusedWarrantNotFound={focusedWarrantNotFound}
                  warrantMode={warrantMode}
                  warrantError={warrantError}
                  initialNowMs={initialNowMs}
                />
              )}
              <CadenceApprovalPanel
                initialProposals={initialProposals}
                focusedProposalId={effectiveFocusedProposalId}
                deferLoad={!bootExtra.loaded && initialProposals === undefined && !effectiveFocusedProposalId}
              />
              {!panel && !selected && <DeliveryHealthPanel deferLoad={!bootExtra.loaded} />}
              <Dialog open={revoke} onOpenChange={setRevoke}>
                <DialogContent
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    revokeTrigger.current?.focus();
                  }}
                >
                  <DialogTitle>Revoke all agents in CRM?</DialogTitle>
                  <DialogDescription>
                    This stops future access for every active and paused agent in this organization. Work already
                    running can finish. This cannot be undone. To pause one temporarily, open its name.
                  </DialogDescription>
                  <DialogFooter>
                    <Button variant="secondary" onClick={() => setRevoke(false)}>
                      Cancel
                    </Button>
                    <button
                      className="crm-btn crm-btn-danger"
                      disabled={busy}
                      onClick={() => {
                        setRevoke(false);
                        void handleKillAllAgents();
                      }}
                    >
                      Revoke all access
                    </button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
              <p>Open an agent to pause it in CRM. Revoking all access stops every agent in this organization.</p>
              {panel === 'agent' && (
                <SettingsPanel
                  title="New agent"
                  action="Add and show key"
                  dirty={!!(agentSlug || agentName || agentTools || agentRung !== 'shadow_mode')}
                  busy={busy}
                  error={banner?.text ?? null}
                  close={resetAgent}
                  submit={handleMintAgent}
                >
                  <p className="crm-help">{agentRung==='shadow_mode'?'It starts by suggesting only, so it cannot change records.':agentRung==='human_approved'?'A person must approve changes first.':'It may act within the limits below.'}</p>

                  <div className="crm-paired-fields">
                  <div className="crm-form-field">
                    <label htmlFor="gov-agent-name" className="crm-form-label">
                      Name
                    </label>
                    <input
                      id="gov-agent-name"
                      className="crm-input"
                      required
                      placeholder="e.g. SDR Inbound Agent"
                      value={agentName}
                      onChange={(e) => setAgentName(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor="gov-agent-slug" className="crm-form-label">
                      Short name
                    </label>
                    <input
                      id="gov-agent-slug"
                      className="crm-input crm-mono"
                      required
                      placeholder="e.g. sdr-inbound"
                      value={agentSlug}
                      onChange={(e) => setAgentSlug(e.target.value)}
                    />
                  </div>
                  </div>
                  <strong className="crm-form-label">May do</strong>
                  {([
                    ['crm_query_records','Read companies and people'],
                    ['crm_log_activity','Write notes'],
                    ['crm_draft_inbox_copilot_reply','Draft email'],
                    ['crm_advance_deal_stage','Move deals'],
                  ] as const).map(([tool,label]) => <label key={tool} className="crm-checkbox-label">
                    <Checkbox checked={selectedTools.includes(tool)} onCheckedChange={checked =>
                      setAgentTools((checked ? [...selectedTools, tool] : selectedTools.filter(value=>value!==tool)).join(', '))}/>
                    {label}
                  </label>)}
                  <p className="crm-help">It can also read deals and custom records directly, without calling tools. With no tools, this key can still read records, propose changes and hold records through the API.</p>
                  <p className="crm-help">The key is shown once, after you add it.</p>
                  <details><summary>More</summary>
                  <div className="crm-form-field">
                    <label htmlFor="gov-agent-rung" className="crm-form-label">
                      How far it may go
                    </label>
                    <CrmSelect
                      id="gov-agent-rung"
                      ariaLabel="How far it may go"
                      value={agentRung}
                      options={AUTONOMY_RUNG_OPTIONS}
                      onChange={(val) => setAgentRung(val as typeof agentRung)}
                    />
                  </div>
                    <label htmlFor="gov-agent-tools" className="crm-form-label">
                      Tool names, separated by commas
                    </label>
                    <input
                      id="gov-agent-tools"
                      className="crm-input crm-mono"
                      aria-label="Tool names"
                      placeholder="Tools (empty = none)"
                      value={agentTools}
                      onChange={(e) => setAgentTools(e.target.value)}
                    />
                  </details>

                </SettingsPanel>
              )}
              {mintedKey && (
                <SidePanel title={`Save the key for ${keyOwner}`} onClose={() => setMintedKey(null)}
                  footer={<div className="crm-panel-buttons">
                  <Button
                    variant="ink"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(mintedKey);
                        setBanner({ tone: 'ok', text: 'Copied' });
                      } catch {
                        setBanner({ tone: 'warn', text: 'Select the key and copy it manually.' });
                      }
                    }}
                  >
                    Copy key
                  </Button>
                  <Button variant="secondary" onClick={() => setMintedKey(null)}>
                    Done
                  </Button>
                  </div>}>
                  <div className="crm-setting-stack">
                    <Notice warning title="This key is shown once."/>
                    <p>Copy it and save it in your credentials manager before closing.</p>
                    {banner && <p role="status">{banner.text}</p>}
                    <label className="crm-form-field">New connection key
                      <input className="crm-input" readOnly value={mintedKey} onFocus={e=>e.target.select()}/>
                    </label>
                    <dl className="crm-plain-facts"><dt>Access</dt><dd>{keyAccess}</dd><dt>Agent</dt><dd>{keyOwner}</dd></dl>
                    <p className="crm-help">Keep this key private. Never put it in browser code.</p>
                  </div>
                </SidePanel>
              )}
              {selected && access && (
                <SidePanel
                  title={selected.display_name}
                  onClose={()=>{if(!busy && (!accessDirty || mayLeaveDraft())) setSelectedId(null)}}
                  footer={<div className="crm-panel-buttons">
                    {selected.status!=='killed' && <Button variant="ink" disabled={!accessDirty || busy} onClick={()=>void saveAccess()}>Save</Button>}
                    <Button variant="secondary" disabled={busy || accessDirty} onClick={()=>{setTesting(selected.id);setSelectedId(null)}}>Run tests</Button>
                    {selected.status!=='killed' && <Button variant="secondary" disabled={busy || accessDirty}
                      onClick={()=>void handleTogglePrincipalStatus(selected,selected.status==='active'?'paused':'active')}>
                      {selected.status==='active'?'Pause agent':'Resume agent'}
                    </Button>}
                  </div>}
                >
                  <div className="crm-setting-stack">
                    {banner?.tone==='err' && <p role="alert">{banner.text}</p>}
                    {selected.status!=='active' && <span>{statusLabel(selected.status)} {selected.killed_reason}</span>}
                    <div className="crm-form-field"><span className="crm-form-label">How far it may go</span>
                      <CrmSelect ariaLabel="How far it may go" disabled={busy || selected.status==='killed'}
                        options={AUTONOMY_RUNG_OPTIONS} value={access.autonomy_rung}
                        onChange={value=>setAccess({...access,autonomy_rung:value as AgentPrincipalRow['autonomy_rung']})}/>
                    </div>
                    <section className="crm-card crm-settings-rows crm-agent-permissions">
                      <strong>May do</strong>
                      <p className="crm-help">Tasks and quote drafts are separate permissions. Drafting does not grant permission to send, change prices or archive records.</p>
                      {[...new Set([...Object.keys(agentPermissions),...(selected.allowed_tools_json ?? [])])].map(tool=>{
                        const label=agentPermissions[tool] ?? tool;
                        return <div key={tool}>
                          <span>{label}</span>
                          <Switch aria-label={label} disabled={busy || selected.status==='killed'} checked={access.allowed_tools_json.includes(tool)}
                            onCheckedChange={checked=>setAccess({...access,allowed_tools_json:checked ?
                              [...access.allowed_tools_json,tool] : access.allowed_tools_json.filter(t=>t!==tool)})}/>
                        </div>;
                      })}
                    </section>
                    <dl className="crm-card crm-plain-facts">
                      <dt>Changes per hour</dt><dd>{selected.max_mutations_per_hour ?? "Not known"}</dd>
                      <dt>Key starts with</dt><dd>{selected.key_prefix || 'Not known'}</dd>
                      <dt>Last used</dt><dd>{selected.last_seen_at ? formatShortDate(selected.last_seen_at) : 'Not known'}</dd>
                    </dl>

                    <details><summary>More</summary>
                    <span>
                      Accepted · {selected.accepted_decisions_count ?? 'Not known'} · Declined · {selected.declined_decisions_count ?? 'Not known'}
                    </span>
                    <p>{selected.slug}</p>
                    {selected.status !== 'killed' && (
                      <button
                        className="crm-btn"
                        disabled={busy || accessDirty}
                        onClick={async () => {
                          setSelectedId(null);
                          if (
                            await review('Revoke access', true)(
                              [
                                `Revoke ${selected.display_name}’s access?`,
                                `${selected.display_name} loses access to CRM. Work already running can finish. Resuming a paused agent is a separate action.`,
                                'Agent · ' + selected.display_name,
                                'May do · ' + toolNames(selected.allowed_tools_json),
                                'Access now · ' + agentStep(selected.autonomy_rung),
                              ].join('\n'),
                            )
                          )
                            void handleTogglePrincipalStatus(selected, 'killed');
                          else setSelectedId(selected.id);
                        }}
                      >
                        Revoke access
                      </button>
                    )}
                    </details>
                  </div>
                </SidePanel>
              )}
              {principals.length ? (
                <DataTable
                  label="Agents"
                  rows={principals}
                  rowId={(a) => a.id}
                  columns={[
                    {
                      id: 'agent',
                      width: '29%',
                      label: 'Agent',
                      phone: 'primary',
                      cell: (a) => (
                        <button className="crm-agent-name crm-settings-name" title={a.display_name} disabled={!!panel || busy} onClick={() => {if(accessDirty && !mayLeaveDraft())return;setAccess({autonomy_rung:a.autonomy_rung,allowed_tools_json:a.allowed_tools_json ?? []});setSelectedId(a.id);setBanner(null)}}>
                          {a.display_name}
                          {a.agent_profile && <small>{a.agent_profile === 'sdr' ? 'Sales development' : a.agent_profile === 'deal_desk' ? 'Deal desk' : formatHumanLabel(a.agent_profile)}</small>}
                          {principals.some((b) => b.id !== a.id && b.display_name === a.display_name)
                            ? ' · ' + a.slug
                            : ''}
                        </button>
                      ),
                    },
                    { id: 'tools', label: 'May do', phone:'extra', width: '31%', cell: (a) => toolNames(a.allowed_tools_json) },
                    { id: 'step', label: 'On its own', phone: 'secondary', cell: (a) => <span style={{fontSize:14,color:'var(--ds-foreground)'}}>{agentStep(a.autonomy_rung)}</span> },
                    { id: 'kept', label: 'Changes you kept', phone:'extra', align:'right', width:'12%', cell: keptDecisions },
                    {
                      id: 'state',
                      label: 'State',
                      phone: 'state',
                      cell: (a) => (
                        <span className="crm-state" data-paused={a.status==='paused'} data-live={a.status==='active'}>
                          {statusLabel(a.status)}
                        </span>
                      ),
                    },
                  ]}
                />
              ) : (
                !loading && !failure && <p>No agents yet</p>
              )}
              {!selected && !panel && <section className="crm-card crm-settings-rows crm-ruled-settings">
                <strong>How far each may go</strong>
                {principals.some(agent => agent.status === 'killed') && <small>Counts include active and paused agents. Revoked agents are excluded.</small>}
                {AUTONOMY_RUNG_OPTIONS.map((o) => (
                  <div key={o.value}>
                    <span>
                      {o.label}
                      <small>{o.hint}</small>
                    </span>
                    {!loading && !failure && <span className="crm-help">{agentCount(o.value)}</span>}
                  </div>
                ))}
              </section>}
              <div className="crm-panel-buttons" hidden={!!panel || !!selected}>
                  <Button variant="secondary" disabled={busy || loading || !!selected} onClick={() => void loadAll()}>
                    Refresh
                  </Button>
                <Button
                  variant="secondary"
                  disabled={busy || !!panel || !!selected}
                  onClick={(event) => {
                    revokeTrigger.current = event.currentTarget;
                    setRevoke(true);
                  }}
                >
                  Revoke all agents
                </Button>
              </div>
              <details hidden={!!panel || !!selected}><summary>More</summary>
                <div>
                  <Button
                    variant="secondary"
                    disabled={!!panel || !!selected}
                    onClick={() => setTesting(principals[0]?.id || 'starter')}
                  >
                    Agent tests
                  </Button>
                </div>
                <strong>For developers</strong>

                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.5rem',
                  }}
                >
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.4375rem',
                      fontWeight: 600,
                      fontSize: '0.875rem',
                    }}
                  >
                    <Terminal size={14} /> Connect Any Agent (94-tool MCP · A2A Agent Card · SDK &amp; stdio)
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', fontSize: '0.75rem' }}>
                    <a
                      className="crm-btn crm-btn-sm"
                      href={`${apiBaseUrl}/v1/agent-card.json`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      agent-card.json
                    </a>
                    <a
                      className="crm-btn crm-btn-sm"
                      href={`${apiBaseUrl}/v1/llms.txt`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      llms.txt
                    </a>
                    <a className="crm-btn crm-btn-sm" href={`${apiBaseUrl}/v1/docs`} target="_blank" rel="noreferrer">
                      /v1/docs
                    </a>
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.5rem',
                  }}
                >
                  <div
                    style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}
                    role="tablist"
                    aria-label="Agent client templates"
                  >
                    {(
                      [
                        ['mcp', 'OpenClaw / Hermes / MCP'],
                        ['grok', 'Grok Bot / REST'],
                        ['eve', 'Eve / Proposal Inbox'],
                        ['stdio', 'Local stdio / SDK'],
                        ['estate', 'Archway Estate'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={connectClient === key}
                        className="crm-chip-toggle"
                        data-active={connectClient === key ? 'true' : undefined}
                        onClick={() => {
                          setConnectClient(key);
                          setCopiedSnippet(false);
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button type="button" className="crm-btn crm-btn-sm" onClick={handleCopyConnect}>
                    {copiedSnippet ? 'Copied' : 'Copy snippet'}
                  </button>
                </div>

                <pre
                  className="crm-mono"
                  style={{
                    margin: 0,
                    padding: '0.75rem',
                    borderRadius: '8px',
                    backgroundColor: 'var(--ds-card)',
                    border: '1px solid var(--ds-line)',
                    fontSize: '0.75rem',
                    lineHeight: 1.5,
                    overflowX: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                  }}
                >
                  {connectSnippet}
                </pre>
              </details>
            </>
          )}
        </>
      )}
      {govSection === 'connectors' && (
        <>
          {view === services[0] && (
            <>
              <section className="crm-card crm-settings-rows crm-ruled-settings">
                <span style={{fontWeight:500}}>Connect</span>
                {(['google', 'microsoft'] as const).map((key) => (
                  <div key={key}>
                    <span>
                      {provider(key)}
                      <small>{key==='google'?'Send and save mail, read busy times, make meeting links':'Outlook mail, busy times, Teams links'}</small>
                    </span>
                    <Button className={integrations?.bindings.some(b=>b.provider===key && b.status==='active' && !b.last_error) ? 'crm-connected-service' : undefined} variant="secondary" disabled={busy || !!panel || !!service} onClick={() => {
                      setSelectedAccount(null);
                      setWorkEmail('');
                      setService(key);
                    }}>
                      {integrations?.bindings.some(b => b.provider === key && b.status === 'active' && !b.last_error) ? 'Connected' : 'Connect'}
                    </Button>
                  </div>
                ))}
                <div>
                  <span>Another mail service<small>IMAP, SMTP and CalDAV</small></span>
                  <Button variant="secondary" disabled={!!service || !!panel || !!bccEmail} onClick={() => setPanel('mail')}>
                    Set up
                  </Button>
                </div>
                <div>
                  <span>Copy address<small>No sign-in. Add a private address in copy to save a message.</small></span>
                  <Button variant="secondary" disabled={!!service || !!panel} onClick={()=>setPanel('copy')}>Make my address</Button>
                </div>
              </section>
              {panel === 'mail' && <ImapCaldavConnectorCard onClose={clearPanel} onConnected={() => void loadAll()} />}
              {!integrations && !loading && <p role="alert">Mailbox status unavailable</p>}
              {panel==='copy' && <SettingsPanel title="Connect a mailbox" action="Make an address"
                dirty={!!bccEmail} busy={busy} error={banner?.tone==='err'?banner.text:null}
                close={()=>{setBccEmail('');clearPanel();}} submit={handleAddBccMailbox}>
                <strong>Private copy address</strong>
                <label className="crm-form-field crm-form-label">Work email<input type="email" required className="crm-input" placeholder="Work email"
                  value={bccEmail} onChange={e=>setBccEmail(e.target.value)}/></label>
                <p>Keep this address private. CRM saves message details without the body.</p>
              </SettingsPanel>}
              {accounts.size > 0 && <DataTable label="Accounts" rows={[...accounts.entries()]} rowId={row=>row[0]}
                columns={[
                  {id:'email',label:'Mailbox',phone:'primary',cell:([key,a])=>
                    <button className="crm-role-name" disabled={!!service || !!panel} aria-label={'Manage ' + a.address} onClick={()=>setSelectedAccount(key)}>
                      {a.address}
                      {!a.mail.length && a.calendars.map(c=><small key={c.id}>{provider(c.provider)}</small>)}
                      {[...new Set([...a.bindings,...a.mail,...a.calendars].map(item=>
                        'last_error' in item && item.last_error ? 'Check failed' :
                        'binding_ref' in item && bindingNeedsM365Reconsent(item) ? 'Re-consent required (missing Mail.ReadWrite / Mail.Send)' :
                        item.status === 'active' ? '' : formatHumanLabel(item.status,'Not known')))].filter(Boolean)
                        .map(status => <small key={status}>{status}</small>)}
                    </button>},
                  {id:'privacy',label:'Saves',phone:'secondary',cell:([,a])=>a.mail.map(m=>privacy(m.privacy_tier)).join(', ') || '—'},
                  {id:'sync',label:'Last sync', phone:'extra',cell:()=> '—'},
                ]}
                rowActions={([,a])=><>
                  {a.mail.filter(m=>m.provider!=='bcc' && m.status==='active').map(m=>
                    <Button key={m.id} variant="secondary" disabled={busy} onClick={()=>void handleSyncMailbox(m.id)}>Sync</Button>)}
                  {a.bindings.length===1 && a.bindings[0]?.status!=='revoked' && <Button variant="secondary" disabled={busy}
                    onClick={()=>void handleRevokeBinding(a.bindings[0]!.binding_ref)}>Disconnect</Button>}
                </>}
              />}
              {selectInlineDiagnosticMailboxes(
                integrations?.mailboxes ?? [],
                new Set((managed?.mail ?? []).map((m) => m.id)),
              ).map((m) => (
                <MailboxBackfillAndDiagnosticCard
                  key={`diag-${m.id}`}
                  mailboxId={m.id}
                  emailAddress={m.email_address}
                  provider={m.provider}
                />
              ))}
              {service && <SidePanel title="Connect a mailbox" onClose={()=>setService(null)}
                footer={<Button variant="secondary" onClick={()=>setService(null)}>Done</Button>}>
                <form className="crm-setting-stack" onSubmit={event=>{
                  event.preventDefault();
                  void handleStartOAuth(service);
                }}>
                  <div className="crm-form-field crm-form-label">Service
                    <CrmSelect ariaLabel="Service" value={service} disabled={busy}
                      options={['google','microsoft'].map(value=>({value,label:provider(value)}))}
                      onChange={value=>setService(value==='google'?'google':'microsoft')}/>
                  </div>
                  <label className="crm-form-field crm-form-label">Work email
                    <input className="crm-input" type="email" autoComplete="email" value={workEmail} onChange={e=>setWorkEmail(e.target.value)}/>
                  </label>
                  <div className="crm-form-field crm-form-label">Save from each message
                    <CrmSelect
                      ariaLabel="Mailbox privacy tier"
                      value={oauthPrivacyTier}
                      disabled={busy}
                      options={[
                        {
                          value: 'subject_and_metadata',
                          label: 'Subject and headers (recommended)',
                          hint: 'Preserves email subjects and headers for threaded inbox replies without storing message bodies.',
                        },
                        {
                          value: 'full_content',
                          label: 'Full message content',
                          hint: 'Stores subjects, headers, and message bodies inside the shared inbox.',
                        },
                        {
                          value: 'metadata_only',
                          label: 'Participants and timestamps only',
                          hint: 'Redacts subjects and bodies. Replies require entering a new subject.',
                        },
                      ]}
                      onChange={(value) =>
                        setOauthPrivacyTier(
                          value === 'full_content' || value === 'metadata_only' ? value : 'subject_and_metadata',
                        )
                      }
                    />
                  </div>
                  {service === 'microsoft' && (
                    <p className="crm-dim">
                      Microsoft 365 requires delegated Mail.ReadWrite and Mail.Send permissions for Draft-then-Send. Existing connections granted only Mail.Read must reconnect and re-consent.
                    </p>
                  )}
                  <p className="crm-dim">You will sign in at {service==='google'?'Google':'Microsoft'} and then return to CRM.</p>
                  <button className="crm-btn" type="submit" disabled={busy}>Continue at {service==='google'?'Google':'Microsoft'}</button>
                  {banner && <p role="status">{banner.text}</p>}
                  {integrations?.mailboxes.some(m=>m.status==='active' && m.provider!=='bcc') && <span className="font-medium">Mail already connected</span>}
                  {integrations?.mailboxes.filter(m=>m.status==='active' && m.provider!=='bcc').map(m=>
                    <div key={m.id} className="crm-setting-stack">
                      <span>{m.email_address}</span>
                      <div className="crm-form-label">Save from each message<p className="text-sm font-normal">{privacy(m.privacy_tier)}</p></div>
                      <Button type="button" variant="secondary" disabled={busy} onClick={()=>void handleSyncMailbox(m.id)}>Check sync</Button>
                    </div>)}
                  <Button type="button" variant="secondary" disabled={busy} onClick={()=>{setService(null);setPanel('copy')}}>Make a private copy address</Button>
                </form>
              </SidePanel>}
              {managed && <SidePanel title="Mailbox" onClose={()=>setSelectedAccount(null)}
                footer={<Button variant="secondary" onClick={()=>setSelectedAccount(null)}>Done</Button>}>
                <div className="crm-setting-stack crm-mailbox-details">
                  <div className="crm-help">{[...new Set([...managed.mail, ...managed.bindings, ...managed.calendars].map(item=>provider(item.provider)))].join(', ')}</div>
                  {banner && <p role="status" className="crm-help"><span className="crm-pill-dot" aria-hidden="true" /> {banner.text}</p>}
                  <label className="crm-form-field">Mailbox<input className="crm-input" readOnly value={managed.address} /></label>
                  <div>Last check<p className="crm-help">Not known</p></div>
                  {managed.mail.map(m=><div key={m.id}>
                    <strong>{provider(m.provider)} · {formatHumanLabel(m.status)}</strong>
                    <dl className="crm-plain-facts"><dt>Save from each message</dt><dd>{privacy(m.privacy_tier)}</dd></dl>
                    {m.daily_send_cap!=null && <p>Daily limit · {m.daily_send_cap}</p>}
                    {m.provider!=='bcc' && m.status==='active' &&
                      <Button style={{width:"100%"}} variant={managed.mail.length === 1 ? "ink" : "secondary"} disabled={busy} onClick={()=>void handleSyncMailbox(m.id)}>Check sync</Button>}
                    {m.provider!=='bcc' && m.status==='active' && (
                      <div style={{marginTop:'0.5rem'}}>
                        <MailboxBackfillAndDiagnosticCard
                          mailboxId={m.id}
                          emailAddress={m.email_address}
                          provider={m.provider}
                          compact
                        />
                      </div>
                    )}
                          {m.bcc_address && (
                            <div>
                              <p style={{overflowWrap:"anywhere"}}>{m.bcc_address}</p>
                              <Button
                                variant="secondary"
                                onClick={async () => {
                                  try {
                                    await navigator.clipboard.writeText(m.bcc_address!);
                                    setCopiedBccId(m.id);
                                    setTimeout(() => setCopiedBccId(null), 1500);
                                  } catch {
                                    setBanner({ tone: 'warn', text: 'Select the address and copy it by hand.' });
                                  }
                                }}
                              >
                                {copiedBccId === m.id ? 'Copied' : 'Copy'}
                              </Button>
                            </div>
                          )}
                  </div>)}
                  <Button variant="secondary" disabled={loading || busy} onClick={()=>void loadAll()}>Refresh</Button>
                  {managed.calendars.map(c=><p key={c.id}>Calendar · {c.timezone} · {formatHumanLabel(c.status)}</p>)}
                  {managed.bindings.map(b=><div key={b.id}>
                    {provider(b.provider)} · {b.last_error?'Check failed':bindingNeedsM365Reconsent(b)?'Re-consent required (missing Mail.ReadWrite / Mail.Send)':formatHumanLabel(b.status)}
                    {b.status!=='revoked' && <div><Button variant="secondary" disabled={busy}
                      onClick={()=>void handleRevokeBinding(b.binding_ref)}>Disconnect</Button></div>}
                  </div>)}
                  {managed.mail.some(m => m.provider !== 'bcc' && m.status === 'active') &&
                    !managed.mail.some(m => m.provider === 'bcc') &&
                    <Button variant="secondary" disabled={busy || !!panel || !!bccEmail} onClick={() => {
                      setSelectedAccount(null);
                      setPanel('copy');
                    }}>Make a private copy address</Button>}
                </div>
              </SidePanel>}
            </>
          )}
          {view === services[1] && <SlackConnectorPanel deferLoad={false} />}
          {view === services[2] && (
            <TranscriptConnectorsPanel
              apiBaseUrl={apiBaseUrl}
              initialConfig={
                bootExtra.transcript_config as NonNullable<
                  Parameters<typeof TranscriptConnectorsPanel>[0]
                >['initialConfig']
              }
            />
          )}
          {view === services[3] && <EnrichmentProvidersPanel deferLoad={false} />}
          {view === services[4] && (
            <>
              <McpConnectorsSection initialJson={bootExtra.mcp_connectors} deferLoad={!bootExtra.loaded} />
              <Disclosure summary="For developers">
                <EnterpriseAdminPanel page="catalog" apiBaseUrl={apiBaseUrl} />
              </Disclosure>
            </>
          )}
        </>
      )}
      {developer && view === development[0] && (
        <>
          {panel === 'hook' && (
            <SettingsPanel
              title="Add a web address"
              action="Add address"
              dirty={!!whName || !!whUrl || whEvents !== '*'}
              busy={busy}
              close={clearPanel}
              submit={handleCreateWebhook}
              error={banner?.text ?? null}
            >
              <div
                className="crm-form-grid"
                style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))' }}
              >
                <div className="crm-form-field">
                  <label htmlFor="gov-wh-name" className="crm-form-label">
                    Subscription name
                  </label>
                  <input
                    id="gov-wh-name"
                    className="crm-input"
                    required
                    placeholder="Signed deals"
                    value={whName}
                    onChange={(e) => setWhName(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="gov-wh-url" className="crm-form-label">
                    Endpoint URL
                  </label>
                  <input
                    id="gov-wh-url"
                    className="crm-input"
                    type="password"
                    autoComplete="new-password"
                    required
                    placeholder="https://hooks.example.com/crm"
                    value={whUrl}
                    onChange={(e) => setWhUrl(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="gov-wh-events" className="crm-form-label">
                    Event filter
                  </label>
                  <input
                    id="gov-wh-events"
                    className="crm-input crm-mono"
                    placeholder="* or crm_deal_*"
                    value={whEvents}
                    onChange={(e) => setWhEvents(e.target.value)}
                  />
                </div>
              </div>
            </SettingsPanel>
          )}
          {mintedWhSecret && (
            <SidePanel title={`Signing secret for ${destinationName}`} onClose={() => setMintedWhSecret(null)}
              footer={<Button variant="ink" onClick={() => setMintedWhSecret(null)}>Done</Button>}>
              <p>This value is shown once. Copy it before closing.</p>
              {banner && <p role="status">{banner.text}</p>}
              <code className="crm-framed" style={{ userSelect: 'all', overflowWrap: 'anywhere', display: 'block', padding: '1rem' }}>{mintedWhSecret}</code>
              <Button
                variant="secondary"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(mintedWhSecret);
                    setBanner({ tone: 'ok', text: 'Copied' });
                  } catch {
                    setBanner({ tone: 'warn', text: 'Select the signing secret and copy it manually.' });
                  }
                }}
              >
                Copy
              </Button>
            </SidePanel>
          )}
          {webhooks.length ? (
            <DataTable
              label="Event deliveries"
              rows={webhooks}
              rowActions={row => <Button variant="secondary" disabled={busy} onClick={() => void removeDestination(row)}>Remove</Button>}
              rowId={(w) => w.id}
              columns={[
                { id: 'name', label: 'Name', phone: 'primary', cell: (w) => <><SettingsName name={w.name}/>{w.status !== 'active' && <small>{formatHumanLabel(w.status)}</small>}</> },
                {
                  id: 'address',
                  label: 'Sends to',
                  cell: (w) => {
                    try {
                      return new URL(w.target_url).origin;
                    } catch {
                      return '—';
                    }
                  },
                },
                {
                  id: 'about',
                  label: 'Events',
                  phone: 'secondary',
                  cell: (w) =>
                    w.event_types_json.map((e) => (e === '*' ? 'All events' : formatHumanLabel(e).replace(/ [A-Z][a-z]+/g, word => word.toLowerCase()))).join(', '),
                },
              ]}
            />
          ) : (
            !loading && !failure && <p>No web addresses yet</p>
          )}
          <Card>
          <CardHeader><CardTitle className="crm-agent-card-title">Recent deliveries</CardTitle></CardHeader>
          {!loading && !failure && !deliveries.length && <p className="crm-help">No recent deliveries.</p>}
          {!!deliveries.length && (
            <DataTable
              label="Recent deliveries"
              rows={deliveries}
              rowActions={r => <div style={{paddingRight:16}}><Button variant="secondary" disabled={busy} onClick={() => void handleReplayDelivery(r.id)}>Send again</Button></div>}
              rowId={(r) => r.id}
              columns={[
                { id: 'event', label: 'Event', width:'44%', phone: 'primary', cell: (r) => eventLabel(r.event_name) },
                { id: 'to', label: 'To', phone: 'secondary', cell: (r) => <span style={{whiteSpace:"normal", overflowWrap:"anywhere"}}>{r.subscription_name}</span> },
                {
                  id: 'status',
                  label: 'Answer',
                  phone: 'extra',
                  cell: (r) => (
                    <div>
                      <Badge className="crm-delivery-state" tone={r.status === 'delivered' ? 'ok' : r.status === 'failed' ? 'err' : 'warn'}>
                        {deliveryStatusLabel(r.status)}
                      </Badge>
                      {r.last_error && r.status !== 'delivered' && <p className="crm-dim">{deliveryReason(r.last_error)}</p>}
                    </div>
                  ),
                },
                { id: 'when', label: 'When', cell: (r) => formatShortDate(r.created_at) },
              ]}
            />
          )}
          </Card>
          {!!deliveries.length && <Disclosure summary="For developers">
            {deliveries.map(row => <p key={row.id}>{row.subscription_name} · HTTP {row.http_status ?? 'Not known'} · Attempts {row.attempts ?? 'Not known'} of {row.max_attempts ?? 'Not known'}</p>)}
          </Disclosure>}
        </>
      )}
      {developer && view === development[1] && (
        <>
          <DeliveryHealthPanel deferLoad={!bootExtra.loaded} />
          <WorkerHealthCard
              initialStatus={
                bootExtra.worker_status as NonNullable<Parameters<typeof WorkerHealthCard>[0]>['initialStatus']
              }
              deferLoad={!bootExtra.loaded}
          >
            <Button variant="secondary" disabled={loading || busy} onClick={() => void loadAll()}>Refresh</Button>
            <section className="crm-card" style={{ display: 'grid', gap: '0.75rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <h2
                  style={{
                    margin: 0,
                    fontSize: '1rem',
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                  }}
                >
                  <Activity size={16} /> Declarative Playbook Runs
                </h2>
                <span className="crm-dim crm-mono">Idempotent per event</span>
              </div>
              {playbookRuns.length === 0 ? (
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                  No playbook runs logged yet. Playbooks fire automatically on Helpdesk VIP escalations, Deal Won / Paid
                  checkout, and high-value rotting deals.
                </p>
              ) : (
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  {playbookRuns.slice(0, 8).map((run) => (
                    <div
                      key={run.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.5rem',
                        paddingTop: '0.5rem',
                        borderTop: '1px solid var(--ds-line)',
                        fontSize: '0.8125rem',
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 600 }}>{formatHumanLabel(run.playbook_slug)}</div>
                        <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>
                          {run.trigger_event_name} · {(run.actions_executed_json ?? []).join(', ')}
                        </div>
                      </div>
                      <span className={`crm-pill ${run.status === 'completed' ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                        {formatHumanLabel(run.status)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </WorkerHealthCard>
          <Card>
            <CardHeader>
              <CardTitle className="crm-agent-card-title">Records an agent is working on</CardTitle>
              <CardDescription>Stops two agents from writing to the same record</CardDescription>
            </CardHeader>
          {leases.length ? (
            <DataTable
              label="Record holds"
              rows={leases}
              rowId={(r) => r.id}
              columns={[
                {
                  id: 'record', width: '45%',
                  label: 'Record',
                  phone: 'primary',
                  cell: (r) => (
                    <Link className="crm-hold-name" title={r.purpose}
                      href={'/records/' + encodeURIComponent(r.object_slug) + '/' + encodeURIComponent(r.record_id)}
                    >
                      {holdName(r) || '—'}
                    </Link>
                  ),
                },
                { id: 'agent', label: 'Agent', phone: 'extra', cell: (r) => <span className="crm-hold-name">{agentNameFor(r.holder_agent_slug)}</span> },
                { id: 'until', label: 'Until', phone: 'extra', cell: (r) => <time style={{whiteSpace:'nowrap'}} dateTime={r.expires_at}>{agentTime(r.expires_at)}</time> },
                {
                  id: 'release', align: 'right',
                  label: '',
                  phone: 'value',
                  cell: (r) => (
                    <Button variant="secondary" disabled={busy} onClick={() => void handleReleaseLease(r)}>
                      Release
                    </Button>
                  ),
                },
              ]}
            />
          ) : (
            !loading && !failure && <EmptyState title="No current holds" />
          )}
          </Card>
          <Card>
            <CardHeader><CardTitle className="crm-agent-card-title">Notes agents left for each other</CardTitle></CardHeader>
            <section className="crm-agent-notes">
            {!loading && !failure && !agentRuns.length && <p className="crm-help">No agent notes yet.</p>}
            {agentRuns.map((r) => (
              <div key={r.id}>
                <span>
                  {agentNameFor(r.agent_slug)}
                  {r.handoff_to_agent && ' to ' + agentNameFor(r.handoff_to_agent)}
                  <small>{r.summary}</small>
                </span>
                <time style={{color:"var(--ds-dim)"}} dateTime={r.created_at} title={formatHumanLabel(r.status)}>
                  {agentTime(r.created_at, true)}
                </time>
              </div>
            ))}
          </section>
          </Card>
          <div className="crm-panel-buttons crm-agent-files">
            Files for agents:
            <a className="crm-btn" href={apiBaseUrl+'/v1/agent-card.json'}>agent-card.json</a>
            <a className="crm-btn" href={apiBaseUrl+'/v1/llms.txt'}>llms.txt</a>
            <a className="crm-btn" href={apiBaseUrl+'/v1/docs'}>API guide</a>
          </div>
        </>
      )}
    </div>
  );
}
