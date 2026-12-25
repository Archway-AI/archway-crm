'use client';

import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import {
  Activity,
  ArrowRight,
  ArrowRightLeft,
  Bot,
  Calendar,
  Check,
  Copy,
  KeyRound,
  Link2,
  Lock,
  Mail,
  OctagonAlert,
  Play,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Unlock,
  Webhook,
} from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { AgentEvalBenchPanel } from './AgentEvalBenchPanel';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { ImapCaldavConnectorCard } from './ImapCaldavConnectorCard';

const AUTONOMY_RUNG_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'shadow_mode', label: 'Rung 1: Shadow Mode', hint: 'Dry-run recommendations only' },
  { value: 'human_approved', label: 'Rung 2: Human Approved', hint: 'Queues proposals for human review' },
  { value: 'bounded_autonomous', label: 'Rung 3: Bounded Autonomous', hint: 'Executes within policy limits' },
];
import { GovernancePoliciesPanel } from './GovernancePoliciesPanel';
import { TranscriptConnectorsPanel } from './TranscriptConnectorsPanel';
import { WorkerHealthCard } from './WorkerHealthCard';

const SlackConnectorPanel = dynamic(
  () => import('./SlackConnectorPanel').then((m) => m.SlackConnectorPanel),
  { ssr: false },
);
const EnrichmentProvidersPanel = dynamic(
  () => import('./EnrichmentProvidersPanel').then((m) => m.EnrichmentProvidersPanel),
  { ssr: false },
);
const EnterpriseAdminPanel = dynamic(
  () => import('./EnterpriseAdminPanel').then((m) => m.EnterpriseAdminPanel),
  { ssr: false },
);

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

export function GovernanceView({
  apiBaseUrl = 'https://api.crm.archwayai.com',
  initialData = null,
}: {
  apiBaseUrl?: string;
  initialData?: Record<string, unknown> | null;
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
  const [loading, setLoading] = useState(!hasInitial);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);

  const [agentSlug, setAgentSlug] = useState('');
  const [agentName, setAgentName] = useState('');
  const [agentRung, setAgentRung] = useState<'shadow_mode' | 'human_approved' | 'bounded_autonomous'>('human_approved');
  const [mintedKey, setMintedKey] = useState<string | null>(null);
  const [agentTools, setAgentTools] = useState('');
  const [connectClient, setConnectClient] = useState<'mcp' | 'grok' | 'eve' | 'stdio' | 'estate'>('mcp');
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const [whName, setWhName] = useState('');
  const [whUrl, setWhUrl] = useState('');
  const [whEvents, setWhEvents] = useState('*');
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
  const [govSection, setGovSection] = useState<'agents' | 'connectors' | 'runtime' | 'policies'>('agents');
  const [v24Tab, setV24Tab] = useState<'none' | 'slack' | 'enrichment' | 'enterprise'>('slack');

  const loadAll = async () => {
    setLoading(true);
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
        fetch('/api/crm/agents/principals').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/webhooks').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/webhooks/deliveries?limit=20').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/playbooks').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/agents/leases').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/agents/runs?limit=20').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/integrations/status').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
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
      const account = qs.get('account');
      const oauthErr = qs.get('oauth_error');
      if (connected) {
        setBanner({
          tone: 'ok',
          text: `Connected ${connected === 'google' ? 'Google Workspace' : 'Microsoft 365'}${account ? ` (${account})` : ''} into the sealed OAuth vault.`,
        });
      } else if (oauthErr) {
        setBanner({ tone: 'err', text: `OAuth connection canceled or failed: ${oauthErr}` });
      }
    }
  }, []);

  const handleStartOAuth = async (provider: 'google' | 'microsoft') => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch(`/api/crm/oauth/${provider}/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope_preset: 'mail_and_calendar', return_to: '/governance' }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        authorize_url?: string;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.authorize_url) {
        setBanner({
          tone: 'warn',
          text: json.error?.message ?? `Configure ${provider === 'google' ? 'Google' : 'Microsoft'} OAuth client credentials on crm-api to connect.`,
        });
        return;
      }
      window.location.href = json.authorize_url;
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeBinding = async (bindingRef: string) => {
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
      setBanner({ tone: 'ok', text: `Revoked ${bindingRef} and paused linked mailbox and calendar.` });
      await loadAll();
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
      setBanner({ tone: 'ok', text: `Signed BCC mailbox ready for ${bccEmail.trim()}.` });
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
      setBanner({ tone: 'ok', text: `Synced ${json.syncedCount ?? 0} new message(s) under privacy tier policy.` });
    } finally {
      setBusy(false);
    }
  };

  const handleMintAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agentSlug.trim() || !agentName.trim()) return;
    setBusy(true);
    setMintedKey(null);
    setBanner(null);
    const allowedTools = agentTools.split(/[\s,]+/).filter(Boolean);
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
      if (json.api_key) setMintedKey(json.api_key);
      setAgentSlug('');
      setAgentName('');
      setAgentTools('');
      setBanner(
        allowedTools.length > 0
          ? { tone: 'ok', text: 'Scoped agent principal minted. Copy the key below — it is never shown again.' }
          : { tone: 'warn', text: 'Agent principal minted with no tools, so its key cannot call any MCP tool. REST reads, proposals and leases stay open. Copy the key below — it is never shown again.' },
      );
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePrincipalStatus = async (p: AgentPrincipalRow, nextStatus: 'active' | 'paused' | 'killed') => {
    setBusy(true);
    try {
      const res = await fetch(`/api/crm/agents/principals/${encodeURIComponent(p.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      const json = (await res.json()) as { ok?: boolean; principal?: AgentPrincipalRow };
      if (res.ok && json.principal) {
        setPrincipals((prev) => prev.map((row) => (row.id === p.id ? json.principal! : row)));
      }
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
        setBanner({ tone: 'err', text: json.error?.message ?? 'Kill switch failed.' });
        return;
      }
      setBanner({ tone: 'warn', text: `Kill switch executed: ${json.killed_count ?? 0} active agent principal(s) immediately revoked.` });
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!whName.trim() || !whUrl.trim()) return;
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
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setBanner({ tone: 'err', text: json.error?.message ?? 'Webhook creation blocked (check HTTPS & SSRF rules).' });
        return;
      }
      if (json.subscription) setWebhooks((prev) => [json.subscription!, ...prev]);
      if (json.signing_secret) setMintedWhSecret(json.signing_secret);
      setWhName('');
      setWhUrl('');
      setBanner({ tone: 'ok', text: 'Signed webhook subscription created.' });
    } finally {
      setBusy(false);
    }
  };

  const handleReplayDelivery = async (deliveryId: string) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/crm/webhooks/deliveries/${encodeURIComponent(deliveryId)}/replay`, {
        method: 'POST',
      });
      if (res.ok) await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const handleReleaseLease = async (lease: AgentLeaseRow) => {
    setBusy(true);
    try {
      const res = await fetch(
        `/api/crm/agents/leases/${encodeURIComponent(lease.object_slug)}/${encodeURIComponent(lease.record_id)}`,
        { method: 'DELETE' },
      );
      if (res.ok) {
        setLeases((prev) => prev.filter((l) => l.id !== lease.id));
        setBanner({ tone: 'ok', text: `Released ${lease.object_slug} lease held by ${lease.holder_agent_slug}.` });
      }
    } finally {
      setBusy(false);
    }
  };

  const tokenPlaceholder = mintedKey ?? '$ARCHWAY_CRM_AGENT_KEY';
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
            `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"crm_create_record","arguments":{"object":"person","data":{"first_name":"Maya","last_name":"Chen","primary_email_norm":"maya@northstarroasters.com"}}}}'`,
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

  return (
    <div className="crm-page crm-page-wide">
      <div className="crm-settings-shell">
        <aside className="crm-settings-nav" aria-label="Governance sections">
          <div className="crm-settings-group">
            <div className="crm-settings-group-label">Governance</div>
            <button
              type="button"
              role="tab"
              aria-selected={govSection === 'agents'}
              data-active={govSection === 'agents'}
              className="crm-settings-nav-item"
              onClick={() => setGovSection('agents')}
            >
              <span className="crm-settings-nav-item-left"><Bot size={14} /> Agents &amp; Evals</span>
              <span className="crm-settings-nav-count">{principals.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={govSection === 'connectors'}
              data-active={govSection === 'connectors'}
              className="crm-settings-nav-item"
              onClick={() => setGovSection('connectors')}
            >
              <span className="crm-settings-nav-item-left"><Mail size={14} /> Mailboxes &amp; Connectors</span>
              <span className="crm-settings-nav-count">{integrations?.mailboxes.length ?? 0}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={govSection === 'runtime'}
              data-active={govSection === 'runtime'}
              className="crm-settings-nav-item"
              onClick={() => setGovSection('runtime')}
            >
              <span className="crm-settings-nav-item-left"><Webhook size={14} /> Webhooks &amp; Runtime</span>
              <span className="crm-settings-nav-count">{webhooks.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={govSection === 'policies'}
              data-active={govSection === 'policies'}
              className="crm-settings-nav-item"
              onClick={() => setGovSection('policies')}
            >
              <span className="crm-settings-nav-item-left"><ShieldCheck size={14} /> Policies &amp; Enterprise</span>
            </button>
          </div>

          <div className="crm-settings-group">
            <div className="crm-settings-group-label">Workspace Settings</div>
            <Link href="/catalog?tab=knowledge" className="crm-settings-nav-item">
              <span className="crm-settings-nav-item-left"><ArrowRight size={14} /> Knowledge &amp; Skills</span>
            </Link>
            <Link href="/catalog?tab=playbooks" className="crm-settings-nav-item">
              <span className="crm-settings-nav-item-left"><ArrowRight size={14} /> Playbooks</span>
            </Link>
            <Link href="/catalog?tab=rbac" className="crm-settings-nav-item">
              <span className="crm-settings-nav-item-left"><ArrowRight size={14} /> Roles &amp; RBAC</span>
            </Link>
            <Link href="/catalog" className="crm-settings-nav-item">
              <span className="crm-settings-nav-item-left"><ArrowRight size={14} /> Commercial Catalog</span>
            </Link>
          </div>
        </aside>

        <div className="crm-settings-body">
          <div className="crm-section-head">
            <div>
              <h1 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 600, letterSpacing: '-0.02em' }}>
                Agent Governance, Webhooks &amp; Evals
              </h1>
              <p className="crm-muted" style={{ margin: '0.2rem 0 0', fontSize: '0.8125rem' }}>
                Manage scoped AI agent principals, emergency kill switch, signed outbound webhooks, connectors, and enterprise controls.
              </p>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
              <button type="button" className="crm-btn crm-btn-sm" disabled={loading || busy} onClick={() => void loadAll()}>
                <RefreshCw size={13} /> Refresh
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-danger crm-btn-sm"
                disabled={busy}
                onClick={handleKillAllAgents}
              >
                <OctagonAlert size={13} /> Kill All Agents
              </button>
            </div>
          </div>

          {banner && (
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
              <section className="crm-card" style={{ display: 'grid', gap: '0.875rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <Bot size={16} /> Agent Principals &amp; Autonomy Ladders
          </h2>
          <span className="crm-dim crm-mono">Scoped key format: acrm_ag.&lt;org&gt;.&lt;hex&gt;</span>
        </div>

        <form onSubmit={handleMintAgent} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="gov-agent-slug" className="crm-form-label">Agent slug</label>
              <input
                id="gov-agent-slug"
                className="crm-input crm-mono"
                required
                placeholder="e.g. sdr-inbound"
                value={agentSlug}
                onChange={(e) => setAgentSlug(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gov-agent-name" className="crm-form-label">Display name</label>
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
              <label htmlFor="gov-agent-tools" className="crm-form-label">Allowed MCP tools</label>
              <input
                id="gov-agent-tools"
                className="crm-input crm-mono"
                aria-label="Allowed MCP tools"
                placeholder="Tools (empty = none)"
                value={agentTools}
                onChange={(e) => setAgentTools(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gov-agent-rung" className="crm-form-label">Autonomy rung</label>
              <CrmSelect
                id="gov-agent-rung"
                ariaLabel="Autonomy rung"
                value={agentRung}
                options={AUTONOMY_RUNG_OPTIONS}
                onChange={(val) => setAgentRung(val as typeof agentRung)}
              />
            </div>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={busy}>
              <KeyRound size={14} /> Mint Scoped Key
            </button>
          </div>
        </form>

        {mintedKey && (
          <div className="crm-approval-callout">
            <strong>Copy scoped agent API key now (shown once):</strong>
            <code className="crm-mono" style={{ wordBreak: 'break-all', fontSize: '0.75rem' }}>{mintedKey}</code>
          </div>
        )}

        <div
          style={{
            border: '1px solid var(--ds-line)',
            borderRadius: '10px',
            padding: '0.875rem',
            backgroundColor: 'var(--ds-ground)',
            display: 'grid',
            gap: '0.625rem',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4375rem', fontWeight: 600, fontSize: '0.875rem' }}>
              <Terminal size={14} /> Connect Any Agent (94-tool MCP · A2A Agent Card · SDK &amp; stdio)
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', fontSize: '0.75rem' }}>
              <a className="crm-btn crm-btn-sm" href={`${apiBaseUrl}/v1/agent-card.json`} target="_blank" rel="noreferrer">
                agent-card.json
              </a>
              <a className="crm-btn crm-btn-sm" href={`${apiBaseUrl}/v1/llms.txt`} target="_blank" rel="noreferrer">
                llms.txt
              </a>
              <a className="crm-btn crm-btn-sm" href={`${apiBaseUrl}/v1/docs`} target="_blank" rel="noreferrer">
                /v1/docs
              </a>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Agent client templates">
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
              {copiedSnippet ? <Check size={13} /> : <Copy size={13} />}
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
        </div>

        <div className="crm-table-wrap">
          <table className="crm-table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Autonomy Rung</th>
                <th>Key Prefix</th>
                <th>Acceptance</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Controls</th>
              </tr>
            </thead>
            <tbody>
              {principals.length === 0 ? (
                <tr>
                  <td colSpan={6} className="crm-muted" style={{ textAlign: 'center', padding: '1rem' }}>
                    No scoped agent principals yet. Mint one above to isolate MCP &amp; API agent traffic.
                  </td>
                </tr>
              ) : (
                principals.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{p.display_name}</div>
                      <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{p.slug}</div>
                    </td>
                    <td>
                      <span className="crm-pill crm-pill-agent">{formatHumanLabel(p.autonomy_rung)}</span>
                      {p.graduation_eligible && (
                        <span className="crm-pill crm-pill-ok" style={{ marginLeft: '0.25rem' }}>Ready to graduate</span>
                      )}
                    </td>
                    <td className="crm-mono crm-dim" style={{ fontSize: '0.75rem' }}>{p.key_prefix}</td>
                    <td className="crm-num">
                      {p.acceptance_rate_bps !== null ? `${(p.acceptance_rate_bps / 100).toFixed(1)}%` : '—'}
                    </td>
                    <td>
                      <span className={`crm-pill ${p.status === 'active' ? 'crm-pill-ok' : p.status === 'killed' ? 'crm-pill-danger' : 'crm-pill-warn'}`}>
                        {formatHumanLabel(p.status)}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: '0.375rem' }}>
                        {p.status === 'active' ? (
                          <button type="button" className="crm-btn crm-btn-sm" onClick={() => handleTogglePrincipalStatus(p, 'paused')}>
                            Pause
                          </button>
                        ) : (
                          <button type="button" className="crm-btn crm-btn-sm" onClick={() => handleTogglePrincipalStatus(p, 'active')}>
                            Restore
                          </button>
                        )}
                        {p.status !== 'killed' && (
                          <button type="button" className="crm-btn crm-btn-sm" onClick={() => handleTogglePrincipalStatus(p, 'killed')}>
                            Kill
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <AgentEvalBenchPanel
        agents={principals}
        onAgentUpdated={() => void loadAll()}
        initialRuns={bootExtra.eval_runs as NonNullable<Parameters<typeof AgentEvalBenchPanel>[0]>['initialRuns']}
        deferLoad={!bootExtra.loaded}
      />
            </>
          )}

          {govSection === 'runtime' && (
            <>
      <section className="crm-card" style={{ display: 'grid', gap: '0.875rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <Webhook size={16} /> Outbound Signed Webhooks &amp; DLQ Replay
          </h2>
          <span className="crm-dim crm-mono">HMAC-SHA256 · SSRF-guarded HTTPS</span>
        </div>

        <form onSubmit={handleCreateWebhook} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="gov-wh-name" className="crm-form-label">Subscription name</label>
              <input
                id="gov-wh-name"
                className="crm-input"
                required
                placeholder="e.g. Zapier Deal Won"
                value={whName}
                onChange={(e) => setWhName(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gov-wh-url" className="crm-form-label">Endpoint URL</label>
              <input
                id="gov-wh-url"
                className="crm-input"
                type="url"
                required
                placeholder="https://hooks.example.com/crm"
                value={whUrl}
                onChange={(e) => setWhUrl(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gov-wh-events" className="crm-form-label">Event filter</label>
              <input
                id="gov-wh-events"
                className="crm-input crm-mono"
                placeholder="* or crm_deal_*"
                value={whEvents}
                onChange={(e) => setWhEvents(e.target.value)}
              />
            </div>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={busy}>
              Add Subscription
            </button>
          </div>
        </form>

        {mintedWhSecret && (
          <div className="crm-approval-callout">
            <strong>Copy HMAC signing secret (shown once):</strong>
            <code className="crm-mono" style={{ wordBreak: 'break-all', fontSize: '0.75rem' }}>{mintedWhSecret}</code>
          </div>
        )}

        {webhooks.length > 0 && (
          <div style={{ display: 'grid', gap: '0.375rem' }}>
            {webhooks.map((w) => (
              <div
                key={w.id}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  padding: '0.5rem 0.75rem',
                  border: '1px solid var(--ds-line)',
                  borderRadius: 'var(--ds-radius-sm)',
                }}
              >
                <div>
                  <strong style={{ fontSize: '0.8125rem' }}>{w.name}</strong>
                  <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{w.target_url}</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                  <span className="crm-pill crm-mono">{w.event_types_json.join(', ')}</span>
                  <span className={`crm-pill ${w.status === 'active' ? 'crm-pill-ok' : ''}`}>{w.status}</span>
                </div>
              </div>
            ))}
          </div>
        )}

        {deliveries.length > 0 && (
          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Subscription</th>
                  <th>Status</th>
                  <th>HTTP</th>
                  <th>When</th>
                  <th style={{ textAlign: 'right' }}>Replay</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((d) => (
                  <tr key={d.id}>
                    <td className="crm-mono" style={{ fontSize: '0.75rem' }}>{d.event_name}</td>
                    <td>{d.subscription_name}</td>
                    <td>
                      <span className={`crm-pill ${d.status === 'delivered' ? 'crm-pill-ok' : d.status === 'dead_letter' ? 'crm-pill-danger' : 'crm-pill-warn'}`}>
                        {formatHumanLabel(d.status)}
                      </span>
                    </td>
                    <td className="crm-mono">{d.http_status ?? '—'}</td>
                    <td className="crm-dim crm-mono">{formatRelativeTime(d.created_at)}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button type="button" className="crm-btn crm-btn-sm" disabled={busy} onClick={() => handleReplayDelivery(d.id)}>
                        <Play size={11} /> Replay
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 20rem), 1fr))', gap: '0.875rem' }}>
        <section className="crm-card" style={{ display: 'grid', gap: '0.75rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
              <Lock size={16} /> Active Record Leases
            </h2>
            <span className="crm-dim crm-mono">{leases.length} active</span>
          </div>
          {leases.length === 0 ? (
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              No active record leases. Bots call <span className="crm-mono">crm_claim_record</span> to avoid colliding on the same deal or buyer.
            </p>
          ) : (
            <div style={{ display: 'grid', gap: '0.5rem' }}>
              {leases.map((lease) => (
                <div
                  key={lease.id}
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
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {lease.holder_agent_slug} · <span className="crm-mono">{lease.object_slug}</span>
                    </div>
                    <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>
                      {lease.purpose} · {lease.record_id.slice(0, 8)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    disabled={busy}
                    onClick={() => handleReleaseLease(lease)}
                  >
                    <Unlock size={12} /> Release
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="crm-card" style={{ display: 'grid', gap: '0.75rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
              <ArrowRightLeft size={16} /> Cross-Bot Runs &amp; Handoffs
            </h2>
            <span className="crm-dim crm-mono">crm://agents/runs</span>
          </div>
          {agentRuns.length === 0 ? (
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              No cross-bot traces yet. Agents log runs and handoffs via <span className="crm-mono">crm_log_handoff</span> to coordinate across bots.
            </p>
          ) : (
            <div style={{ display: 'grid', gap: '0.5rem' }}>
              {agentRuns.slice(0, 8).map((run) => (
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
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {run.agent_slug}
                      {run.handoff_to_agent ? ` → ${run.handoff_to_agent}` : ''}
                    </div>
                    <div className="crm-muted" style={{ fontSize: '0.75rem' }}>
                      {run.summary}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', flexShrink: 0 }}>
                    <span className={`crm-pill ${run.status === 'handoff' ? 'crm-pill-agent' : run.status === 'completed' ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                      {run.status}
                    </span>
                    <span className="crm-dim crm-mono" style={{ fontSize: '0.6875rem' }}>
                      {formatRelativeTime(run.created_at)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <WorkerHealthCard
        initialStatus={bootExtra.worker_status as NonNullable<Parameters<typeof WorkerHealthCard>[0]>['initialStatus']}
        deferLoad={!bootExtra.loaded}
      />

      <section className="crm-card" style={{ display: 'grid', gap: '0.75rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <Activity size={16} /> Declarative Playbook Runs
          </h2>
          <span className="crm-dim crm-mono">Idempotent per event</span>
        </div>
        {playbookRuns.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            No playbook runs logged yet. Playbooks fire automatically on Helpdesk VIP escalations, Deal Won / Paid checkout, and high-value rotting deals.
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
                  {run.status}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
            </>
          )}

          {govSection === 'connectors' && (
            <>
      <section className="crm-card" style={{ display: 'grid', gap: '0.875rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
              <Mail size={16} /> Rep Mailboxes, Calendars &amp; OAuth Connectors
            </h2>
            <p className="crm-muted" style={{ margin: '0.25rem 0 0', fontSize: '0.8125rem' }}>
              Connect Google Workspace or Microsoft 365 via AES-256-GCM sealed OAuth PKCE bindings, or use zero-OAuth signed Cloudflare BCC capture.
            </p>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <span className={`crm-pill ${integrations?.oauth.vault_configured ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
              Vault {integrations?.oauth.vault_configured ? 'Sealed' : 'Key needed'}
            </span>
            <span className="crm-pill crm-mono">
              BCC {integrations?.mail_transport.reply_to_domain ?? 'inbound.crm.archwayai.com'}
            </span>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))', gap: '0.75rem' }}>
          <div style={{ padding: '0.875rem', border: '1px solid var(--ds-line)', borderRadius: '10px', display: 'grid', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <strong style={{ fontSize: '0.875rem' }}>Google Workspace</strong>
              <span className={`crm-pill ${integrations?.oauth.providers.google.configured ? 'crm-pill-ok' : ''}`}>
                {integrations?.oauth.providers.google.configured ? 'OAuth Ready' : 'Env Required'}
              </span>
            </div>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
              Gmail 1:1 send/sync + live Google Calendar Free-Busy and automatic Meet invites.
            </p>
            <div>
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                disabled={busy}
                onClick={() => handleStartOAuth('google')}
              >
                <Link2 size={12} /> Connect Google Workspace
              </button>
            </div>
          </div>

          <div style={{ padding: '0.875rem', border: '1px solid var(--ds-line)', borderRadius: '10px', display: 'grid', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <strong style={{ fontSize: '0.875rem' }}>Microsoft 365</strong>
              <span className={`crm-pill ${integrations?.oauth.providers.microsoft.configured ? 'crm-pill-ok' : ''}`}>
                {integrations?.oauth.providers.microsoft.configured ? 'OAuth Ready' : 'Env Required'}
              </span>
            </div>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
              Microsoft Graph Outlook delta sync + live getSchedule availability and Teams booking invites.
            </p>
            <div>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={busy}
                onClick={() => handleStartOAuth('microsoft')}
              >
                <Link2 size={12} /> Connect Microsoft 365
              </button>
            </div>
          </div>

          <form
            onSubmit={handleAddBccMailbox}
            style={{ padding: '0.875rem', border: '1px solid var(--ds-line)', borderRadius: '10px', display: 'grid', gap: '0.5rem' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <strong style={{ fontSize: '0.875rem' }}>Zero-OAuth Signed BCC</strong>
              <span className="crm-pill crm-pill-ok">Active</span>
            </div>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
              Generate a signed per-rep BCC capture address routed through the Cloudflare Email Worker.
            </p>
            <div style={{ display: 'flex', gap: '0.375rem' }}>
              <input
                className="crm-input"
                type="email"
                required
                placeholder="rep@company.com"
                value={bccEmail}
                onChange={(e) => setBccEmail(e.target.value)}
                style={{ fontSize: '0.75rem' }}
              />
              <button type="submit" className="crm-btn crm-btn-sm" disabled={busy || !bccEmail.trim()}>
                Add
              </button>
            </div>
          </form>
        </div>

        <ImapCaldavConnectorCard onConnected={() => void loadAll()} />

        {(integrations?.bindings.length ?? 0) > 0 && (
          <div style={{ display: 'grid', gap: '0.5rem', paddingTop: '0.25rem' }}>
            <div className="crm-dim" style={{ fontSize: '0.75rem', fontWeight: 600 }}>Sealed OAuth Bindings</div>
            {integrations!.bindings.map((b) => (
              <div
                key={b.id}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  paddingTop: '0.5rem',
                  borderTop: '1px solid var(--ds-line)',
                  fontSize: '0.8125rem',
                }}
              >
                <div>
                  <strong>{b.account_email}</strong> · <span className="crm-mono">{b.binding_ref}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                  <span className={`crm-pill ${b.status === 'active' ? 'crm-pill-ok' : 'crm-pill-warn'}`}>{b.status}</span>
                  {b.status === 'active' && (
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={busy}
                      onClick={() => handleRevokeBinding(b.binding_ref)}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 18rem), 1fr))', gap: '0.75rem' }}>
          <div style={{ display: 'grid', gap: '0.5rem' }}>
            <div className="crm-dim" style={{ fontSize: '0.75rem', fontWeight: 600 }}>Connected Mailboxes ({integrations?.mailboxes.length ?? 0})</div>
            {(integrations?.mailboxes.length ?? 0) === 0 ? (
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>No rep mailboxes connected yet.</p>
            ) : (
              integrations!.mailboxes.map((m) => (
                <div
                  key={m.id}
                  style={{
                    display: 'grid',
                    gap: '0.375rem',
                    paddingTop: '0.5rem',
                    borderTop: '1px solid var(--ds-line)',
                    fontSize: '0.8125rem',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <div>
                      <strong>{m.email_address}</strong>{' '}
                      <span className="crm-pill crm-mono">{m.provider}</span>{' '}
                      <span className="crm-pill">{m.privacy_tier}</span>
                    </div>
                    <div style={{ display: 'flex', gap: '0.375rem' }}>
                      {m.provider !== 'bcc' && m.status === 'active' && (
                        <button type="button" className="crm-btn crm-btn-sm" disabled={busy} onClick={() => handleSyncMailbox(m.id)}>
                          <RefreshCw size={11} /> Sync
                        </button>
                      )}
                      {m.bcc_address && (
                        <button
                          type="button"
                          className="crm-btn crm-btn-sm"
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(m.bcc_address!);
                              setCopiedBccId(m.id);
                              setTimeout(() => setCopiedBccId(null), 1500);
                            } catch {}
                          }}
                        >
                          {copiedBccId === m.id ? <Check size={11} /> : <Copy size={11} />}
                          {copiedBccId === m.id ? 'Copied BCC' : 'Copy BCC'}
                        </button>
                      )}
                    </div>
                  </div>
                  {m.bcc_address && (
                    <div className="crm-dim crm-mono" style={{ fontSize: '0.6875rem', wordBreak: 'break-all' }}>
                      {m.bcc_address}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          <div style={{ display: 'grid', gap: '0.5rem' }}>
            <div className="crm-dim" style={{ fontSize: '0.75rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Calendar size={12} /> Connected Calendars ({integrations?.calendars.length ?? 0})
            </div>
            {(integrations?.calendars.length ?? 0) === 0 ? (
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
                No external calendars linked. Public booking links fall back to workspace working hours until Google or Microsoft Calendar is connected.
              </p>
            ) : (
              integrations!.calendars.map((cal) => (
                <div
                  key={cal.id}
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
                    <strong>{cal.calendar_email}</strong>
                    <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>
                      {cal.provider} · {cal.timezone}
                    </div>
                  </div>
                  <span className={`crm-pill ${cal.status === 'active' ? 'crm-pill-ok' : 'crm-pill-warn'}`}>{cal.status}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      <TranscriptConnectorsPanel
        apiBaseUrl={apiBaseUrl}
        initialConfig={bootExtra.transcript_config as NonNullable<Parameters<typeof TranscriptConnectorsPanel>[0]>['initialConfig']}
        deferLoad={!bootExtra.loaded}
      />

      <SlackConnectorPanel deferLoad={false} />
      <EnrichmentProvidersPanel deferLoad={false} />
            </>
          )}

          {govSection === 'policies' && (
            <>
      <GovernancePoliciesPanel bootstrap={bootExtra.loaded ? bootExtra : null} deferLoad={!bootExtra.loaded} />

      <section className="crm-card" style={{ display: 'grid', gap: '0.75rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
              Enterprise Administration, Teams, Territories &amp; SSO
            </h2>
            <p className="crm-muted" style={{ margin: '0.25rem 0 0', fontSize: '0.8125rem' }}>
              Configure sales teams, territory routing, SAML/OIDC SSO, SCIM 2.0 provisioning, and the browser clipper.
            </p>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Platform and enterprise controls">
            {([
              ['enterprise', 'Teams, Territories, SSO & SCIM'],
              ['slack', 'Slack Briefs & Approvals'],
              ['enrichment', 'Enrichment & Embeddings'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={v24Tab === key}
                className="crm-chip-toggle"
                data-active={v24Tab === key ? 'true' : undefined}
                onClick={() => setV24Tab((prev) => (prev === key ? 'none' : key))}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {v24Tab === 'enterprise' && <EnterpriseAdminPanel apiBaseUrl={apiBaseUrl} deferLoad={false} />}
        {v24Tab === 'slack' && <SlackConnectorPanel deferLoad={false} />}
        {v24Tab === 'enrichment' && <EnrichmentProvidersPanel deferLoad={false} />}
      </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
