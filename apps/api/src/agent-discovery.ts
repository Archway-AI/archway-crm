export function buildAgentCard(baseUrl: string, appBaseUrl?: string): Record<string, unknown> {
  const origin = baseUrl.replace(/\/+$/, '');
  const resolvedAppUrl = (
    appBaseUrl?.trim() ||
    process.env.CRM_APP_URL?.trim() ||
    process.env.CRM_APP_PUBLIC_URL?.trim() ||
    'http://127.0.0.1:3020'
  ).replace(/\/+$/, '');
  return {
    schema: 'archway.agent-card.v1',
    protocol: 'a2a-mcp-hybrid',
    name: 'Archway CRM',
    version: '2.7.0',
    license: 'Apache-2.0',
    description:
      'Agent-first B2B CRM governed by Rust/WASM crm-kernel, Postgres 18 FORCE RLS, and Archway Action Ledger. Usable standalone or across the Archway Estate.',
    endpoints: {
      mcp: `${origin}/v1/mcp`,
      openapi: `${origin}/v1/openapi.json`,
      docs: `${origin}/v1/docs`,
      llms_txt: `${origin}/v1/llms.txt`,
      llms_full_txt: `${origin}/v1/llms-full.txt`,
      filesystem: `${origin}/v1/filesystem`,
      connectors_mcp: `${origin}/v1/connectors/mcp`,
      governance_policies: `${origin}/v1/governance/policies`,
      events_sse: `${origin}/v1/events/stream`,
      simulate: `${origin}/v1/agents/simulate`,
      proposals: `${origin}/v1/agent-proposals`,
      leases: `${origin}/v1/agents/leases`,
      runs: `${origin}/v1/agents/runs`,
      integrations: `${origin}/v1/integrations/status`,
      portal_tokens: `${origin}/v1/portals/tokens`,
      eval: `${origin}/v1/agents/eval`,
      ask_stream: `${origin}/v1/agent/ask/stream`,
      semantic_search: `${origin}/v1/search/semantic`,
      slack: `${origin}/v1/integrations/slack`,
      enrichment_policy: `${origin}/v1/enrichment/policy`,
      relationships: `${origin}/v1/intelligence/relationships`,
      clipper: `${origin}/v1/clipper/upsert`,
      pipelines: `${origin}/v1/pipelines`,
      scim_users: `${origin}/v1/scim/v2/Users`,
      health: `${origin}/healthz`,
    },
    authentication: {
      schemes: [
        {
          type: 'http',
          scheme: 'bearer',
          kind: 'scoped_agent_key',
          format: 'acrm_ag.<org_id>.<hex>',
          mint_ui: `${resolvedAppUrl}/governance`,
        },
        {
          type: 'http',
          scheme: 'bearer',
          kind: 'archway_console_oidc_jwt',
        },
        {
          type: 'http',
          scheme: 'bearer',
          kind: 'standalone_user_session',
          format: 'acrm_usr.<payload>.<sig>',
          sign_in_ui: `${resolvedAppUrl}/sign-in`,
        },
        {
          type: 'http',
          scheme: 'bearer',
          kind: 'standalone_operator_token',
          optional_headers: ['x-archway-org-id', 'x-archway-role', 'x-archway-actor-id'],
        },
      ],
      headers: {
        idempotency: 'Idempotency-Key',
        budget_limit: 'X-Agent-Mutations-Limit',
        budget_remaining: 'X-Agent-Mutations-Remaining',
        autonomy_rung: 'X-Agent-Autonomy-Rung',
      },
    },
    capabilities: {
      mcp_protocol_version: '2025-06-18',
      mcp_transport: 'streamable-http',
      mcp_tools: 104,
      mcp_resources: 6,
      mcp_prompts: 4,
      multi_pipeline_customization: true,
      grounded_ask_and_act: true,
      zero_entry_auto_capture: true,
      collaborative_inbox_copilot: true,
      dual_mode_kb_filesystem: true,
      per_user_agent_memory: true,
      per_channel_governance_policy: true,
      soft_delete_restore: true,
      outbound_mcp_connectors: true,
      cross_record_validation_and_formulas: true,
      durable_held_playbooks: true,
      autonomous_meeting_prep: true,
      streaming_sse: true,
      signed_webhooks: true,
      idempotency_keys: true,
      compact_projections: true,
      multi_agent_leases: true,
      cross_bot_handoffs: true,
      oauth_sealed_vault: true,
      live_calendar_free_busy: true,
      zero_write_simulation: true,
      human_approval_inbox: true,
      action_ledger_governance: true,
    },
    autonomy_rungs: {
      shadow_mode: 'Read-only queries, zero-write simulation, and queueing human proposals to /today.',
      human_approved: 'Scoped reads and audited low-risk writes; high-risk actions require Action Ledger warrants.',
      bounded_autonomous: 'Scoped reads and audited writes within hourly mutation budget; Action Ledger enforces risk ceilings.',
    },
    client_profiles: {
      openclaw: { transport: 'mcp', endpoint: `${origin}/v1/mcp`, discovery: `${origin}/v1/llms.txt` },
      hermes: { transport: 'mcp', endpoint: `${origin}/v1/mcp`, discovery: `${origin}/v1/agent-card.json` },
      grok_bot: { transport: 'mcp', endpoint: `${origin}/v1/mcp`, openapi: `${origin}/v1/openapi.json` },
      eve: { transport: 'mcp', endpoint: `${origin}/v1/mcp`, human_inbox: `${origin}/v1/agent-proposals` },
      archway_estate: { transport: 'mcp', auth: 'oidc_jwt_v1', manifest: 'console-app.manifest.json' },
    },
    safety_invariants: [
      'Never generate raw SQL; compile filters via crm-kernel Filter AST or /v1/nl-filter.',
      'Run /v1/agents/simulate or crm_simulate_action before high-risk stage moves, quote sends, or merges.',
      'Never self-approve Action Ledger warrants; surface approvalUrl to human operators.',
      'Pass Idempotency-Key on REST write retries. /v1/mcp ignores it, so check whether a tool call took effect before you retry it.',
      'Keep cold outbound mail off Lane 2 transactional endpoints.',
    ],
  };
}

export function buildLlmsTxt(baseUrl: string): string {
  const origin = baseUrl.replace(/\/+$/, '');
  return [
    '# Archway CRM',
    '',
    '> Agent-first, Apache-2.0 B2B CRM backed by Rust/WASM crm-kernel, Postgres 18 FORCE RLS (112 tables), 104-tool MCP, Dual-Mode archway.kb.v1 Knowledge and Skills virtual filesystem, private per-user cross-chat memory, three-channel governance policies, soft delete and restore, mailbox capture modes with reversible exclusion quarantine, outbound MCP client connectors, cross-record validation rules and computed formula/rollup fields, durable held-run playbooks, autonomous CRM-first meeting prep, grounded Ask & Act Revenue Agent, zero-entry auto-capture, Collaborative Inbox 2.0 with AI Copilot, cadence controls, real-time SSE notifications, TypeScript and Python SDKs, and Action Ledger governance.',
    '',
    '## Quick connect',
    `- MCP JSON-RPC 2.0 (Streamable HTTP): ${origin}/v1/mcp`,
    `- Local MCP stdio bridge: archway-crm mcp-stdio --api-url ${origin} --token $ARCHWAY_CRM_AGENT_KEY`,
    `- OpenAPI 3.1 JSON: ${origin}/v1/openapi.json`,
    `- Interactive API Explorer: ${origin}/v1/docs`,
    `- Agent Card (A2A): ${origin}/v1/agent-card.json`,
    `- Multi-Agent Leases & Handoffs: ${origin}/v1/agents/leases and ${origin}/v1/agents/runs`,
    `- Rep OAuth Connectors & Mailboxes: ${origin}/v1/integrations/status and ${origin}/v1/oauth/{provider}/start`,
    `- Signed Buyer Portals: ${origin}/v1/portals/tokens`,
    `- Org SSE Event Stream: ${origin}/v1/events/stream`,
    '',
    '## Authentication',
    '- Header: Authorization: Bearer acrm_ag.<org_id>.<hex> (scoped agent key minted at /governance), Console OIDC JWT, or standalone token.',
    '- A scoped agent key can call only the MCP tools named in its allowed_tools, and none by default. All persistent writes (including proposals, leases, and handoff runs) go through POST /v1/mcp; non-read REST routes return 403 AGENT_SCOPED_TO_MCP.',
    '- Budget headers returned for scoped agents: X-Agent-Slug, X-Agent-Autonomy-Rung, X-Agent-Mutations-Limit, X-Agent-Mutations-Remaining.',
    '- Retry safety: pass Idempotency-Key on REST POST/PUT/PATCH/DELETE writes (15-minute org-scoped replay cache). POST /v1/mcp ignores it, so check whether a tool call took effect before you retry it.',
    '',
    '## Token-efficient reads',
    '- POST /v1/objects/{slug}/query supports { "compact": true } or { "fields": ["id", "title", "stage_slug", "amount_cents"] }.',
    '- GET /v1/objects/{slug}/records/{id}/360?compact=1 caps activities and history for fast agent context loading.',
    '- POST /v1/search/hybrid searches deals, companies, people, activities, quotes, and institutional memories in one call.',
    '',
    '## Governance and human-in-the-loop',
    '- Call crm_simulate_action (or POST /v1/agents/simulate) before stage moves, quote issuance, or merges.',
    '- Call crm_queue_proposal via POST /v1/mcp (when granted in allowed_tools) to drop structured approval cards directly into the operator /today inbox (allowed even in shadow_mode; human operators may also use POST /v1/agent-proposals).',
    '- High-risk tools (crm_issue_quote, crm_advance_deal_stage, crm_propose_merge) fail closed without a verified Archway Action Ledger warrant.',
    '- Records cannot be archived by autonomous agents directly; queue a proposal for human review.',
    '',
  ].join('\n');
}

const COMPACT_FIELDS_BY_SLUG: Record<string, string[]> = {
  deal: ['id', 'title', 'pipeline_slug', 'stage_slug', 'status', 'amount_cents', 'currency', 'probability_bps', 'close_date', 'company_id', 'primary_person_id', 'owner_id', 'updated_at'],
  company: ['id', 'name', 'domain_norm', 'industry', 'arr_cents', 'currency', 'lifecycle_stage', 'owner_id', 'updated_at'],
  person: ['id', 'first_name', 'last_name', 'primary_email_norm', 'title', 'company_id', 'relationship_score', 'consent_state', 'owner_id', 'updated_at'],
};

export function projectQueryRows(
  slug: string,
  rows: Array<Record<string, unknown>>,
  opts: { compact?: boolean; fields?: string[] },
): Array<Record<string, unknown>> {
  const requested = Array.isArray(opts.fields)
    ? opts.fields.filter((f): f is string => typeof f === 'string' && f.length > 0 && f.length <= 64)
    : null;

  if (requested && requested.length > 0) {
    const keep = new Set(['id', ...requested]);
    return rows.map((row) => {
      const projected: Record<string, unknown> = {};
      for (const k of keep) {
        if (k in row) projected[k] = row[k];
      }
      return projected;
    });
  }

  if (!opts.compact) return rows;

  const defaults = COMPACT_FIELDS_BY_SLUG[slug];
  if (!defaults) {
    return rows.map((row) => ({
      id: row.id,
      display_name: row.display_name,
      owner_id: row.owner_id,
      values_json: row.values_json,
      updated_at: row.updated_at,
    }));
  }

  return rows.map((row) => {
    const projected: Record<string, unknown> = {};
    for (const k of defaults) {
      if (k in row) projected[k] = row[k];
    }
    return projected;
  });
}

export function compactRecordContext(ctxOut: {
  object: Record<string, unknown>;
  record: Record<string, unknown>;
  redirectedFrom: string | null;
  links: Array<Record<string, unknown>>;
  related: {
    company: Record<string, unknown> | null;
    people: Array<Record<string, unknown>>;
    deals: Array<Record<string, unknown>>;
    quotes: Array<Record<string, unknown>>;
  };
  activities: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
  history: Array<Record<string, unknown>>;
  relationshipBreakdown: { score: number; band: string } | null;
}): Record<string, unknown> {
  return {
    compact: true,
    object: {
      slug: ctxOut.object.slug,
      singular_name: ctxOut.object.singular_name,
      kind: ctxOut.object.kind,
    },
    record: ctxOut.record,
    redirectedFrom: ctxOut.redirectedFrom,
    relationshipBreakdown: ctxOut.relationshipBreakdown,
    links: ctxOut.links.slice(0, 15),
    related: {
      company: ctxOut.related.company,
      people: ctxOut.related.people.slice(0, 12),
      deals: ctxOut.related.deals.slice(0, 12),
      quotes: ctxOut.related.quotes.slice(0, 5),
    },
    activities: ctxOut.activities.slice(0, 10).map((a) => ({
      id: a.id,
      kind: a.kind,
      summary: a.summary,
      actor_kind: a.actor_kind,
      occurred_at: a.occurred_at,
    })),
    tasks: ctxOut.tasks.slice(0, 10),
    history: ctxOut.history.slice(0, 10),
  };
}

export interface AgentErrorRemediation {
  action: string;
  suggested_tool?: string;
  hint: string;
}

export function buildErrorRemediation(code: string, details?: unknown): AgentErrorRemediation | undefined {
  switch (code) {
    case 'STAGE_GATE_FAILED':
      return {
        action: 'fill_required_fields_and_simulate',
        suggested_tool: 'crm_simulate_action',
        hint: 'Populate the missing fields listed in error.details, run crm_simulate_action to verify zero violations, then retry the stage move.',
      };
    case 'APPROVAL_REQUIRED':
    case 'WARRANT_REQUIRED':
      return {
        action: 'request_human_approval',
        suggested_tool: 'crm_queue_proposal',
        hint: 'This action requires human approval. Call crm_advance_deal_stage / crm_issue_quote with Action Ledger or queue a /today approval card via crm_queue_proposal.',
      };
    case 'DUPLICATE_RECORD':
      return {
        action: 'lookup_and_update_existing',
        suggested_tool: 'crm_hybrid_search',
        hint: 'A record with this unique email or domain already exists. Locate it via crm_hybrid_search and update it via crm_update_record instead of creating a duplicate.',
      };
    case 'SHADOW_MODE_ONLY':
      return {
        action: 'simulate_or_queue_proposal',
        suggested_tool: 'crm_queue_proposal',
        hint: 'This agent is in shadow_mode. Use crm_simulate_action to preview impact or crm_queue_proposal to send a reviewable card to the operator /today inbox.',
      };
    case 'AGENT_BUDGET_EXCEEDED':
      return {
        action: 'backoff_until_next_hour',
        hint: 'Hourly mutation quota reached. Inspect X-Agent-Mutations-Remaining and resume reads or wait for the next hourly window.',
      };
    case 'TOOL_NOT_ALLOWED':
    case 'AGENT_SCOPED_TO_MCP':
      return {
        action: 'use_allowed_mcp_tools',
        suggested_tool: 'tools/list',
        hint: 'Call POST /v1/mcp with method "tools/list" to inspect the exact tools permitted for this scoped agent key.',
      };
    case 'RECORD_LEASE_HELD':
      return {
        action: 'wait_or_handoff',
        suggested_tool: 'crm_list_agent_runs',
        hint: 'Another agent holds an active lease on this record. Wait until error.details.expires_at, check crm_list_agent_runs for status, or log a handoff via crm_log_handoff.',
      };
    case 'LEASE_NOT_OWNED':
      return {
        action: 'pass_matching_lease_token',
        hint: 'Only the lease holder (with matching lease_token) or a human org admin can release an active record lease.',
      };
    case 'IDEMPOTENCY_KEY_REUSED':
      return {
        action: 'generate_fresh_idempotency_key',
        hint: 'Idempotency-Key was already used with a different request payload. Generate a new UUID key for distinct writes.',
      };
    case 'IDEMPOTENCY_RECEIPT_UNCERTAIN':
      return {
        action: 'reconcile_before_retrying',
        hint: 'A prior request with this Idempotency-Key may have committed, but its durable receipt could not be saved. Read the target resource to confirm whether the change landed before issuing a fresh Idempotency-Key.',
      };
    case 'EMAIL_DELIVERY_UNCERTAIN':
    case 'DELIVERY_UNCERTAIN':
      return {
        action: 'reconcile_outbound_mail_intent',
        hint: 'An outbound email dispatch has an uncertain delivery status on a non-idempotent transport. Inspect provider delivery logs, then confirm delivery or release for retry via /v1/ops/delivery-health/outbound-mail/{intentKey}/confirm-sent or /release-for-retry before retrying.',
      };
    case 'MERGE_COMMERCIAL_DEPENDENCY':
      return {
        action: 'resolve_commercial_dependencies_or_swap_survivor',
        hint: 'The deal being archived has active quotes, buyer rooms, pending signers, or linked subscriptions. Keep that deal as the survivor, or void/resolve its commercial dependencies before merging.',
      };
    case 'DEAL_ARCHIVED_OR_MERGED':
      return {
        action: 'target_active_survivor_deal',
        hint: 'The quote belongs to a deal that has been archived or merged. Inspect the survivor deal before issuing or accepting a replacement quote.',
      };
    case 'MAILBOX_SEND_DELIVERY_UNCERTAIN':
    case 'MAILBOX_DELIVERY_PERSISTENCE_UNCERTAIN':
      return {
        action: 'reconcile_mailbox_sent_folder',
        hint: 'An outbound mailbox send attempt is pending or accepted without finalized CRM persistence. Sync or inspect the rep mailbox sent folder before retrying with a new idempotency_key.',
      };
    case 'WORKSPACE_POLICY_DENIED':
      return {
        action: 'respect_channel_governance_policy',
        hint: 'Workspace channel policy blocks this mutation on the current channel (in_app, agents, or api). Queue a human proposal or ask an org owner to adjust /governance channel policies.',
      };
    case 'VALIDATION_RULE_FAILED':
      return {
        action: 'satisfy_cross_record_validation_rules',
        hint: 'Inspect error.details.violations for missing fields, required linked contacts/documents, or linked-record field conditions before retrying.',
      };
    default:
      if (details && typeof details === 'object' && 'violations' in details) {
        return {
          action: 'fix_validation_errors',
          hint: 'Inspect error.details.violations and retry with valid field values.',
        };
      }
      return undefined;
  }
}

export function buildLlmsFullTxt(
  baseUrl: string,
  tools: Array<{ name: string; description: string; annotations?: { readOnlyHint?: boolean; requiresActionLedgerWarrant?: boolean } }>,
  openapiPaths: Record<string, Record<string, { summary?: string; tags?: string[] }>>,
): string {
  const origin = baseUrl.replace(/\/+$/, '');
  const lines: string[] = [
    buildLlmsTxt(origin),
    '',
    '## Single-File Reference (`llms-full.txt`)',
    `- Base URL: ${origin}`,
    `- OpenAPI JSON: ${origin}/v1/openapi.json`,
    `- Dual-Mode Knowledge & Skills (` + '`archway.kb.v1`' + `): GET/PUT/DELETE ${origin}/v1/filesystem/{path}, POST ${origin}/v1/kb/propose`,
    `- Per-User Agent Memory: GET/POST/DELETE ${origin}/v1/agent/memory`,
    `- Per-Channel Governance Matrix & Agent Settings: GET/PUT ${origin}/v1/governance/policies, GET/PUT ${origin}/v1/agent/settings`,
    `- Soft Delete & Restore: GET ${origin}/v1/deleted-items, POST ${origin}/v1/objects/{slug}/records/{id}/restore`,
    `- Outbound MCP Client Connectors: GET/POST/DELETE ${origin}/v1/connectors/mcp, POST ${origin}/v1/connectors/mcp/{slug}/discover, POST ${origin}/v1/connectors/mcp/{slug}/invoke`,
    `- Capture Policies & Reversible Exclusion Quarantine: GET/PUT ${origin}/v1/capture/policy, GET ${origin}/v1/capture/exclusions, POST ${origin}/v1/capture/exclusions/{id}/restore`,
    `- Cross-Record Validation Rules & Computed Formulas: GET/POST/DELETE ${origin}/v1/validation-rules, GET/POST/DELETE ${origin}/v1/formula-fields`,
    `- Autonomous CRM-First Meeting Prep: GET/POST ${origin}/v1/meetings/prep, PATCH ${origin}/v1/meetings/prep/{id}/correction`,
    `- Durable Playbook Held Runs: POST ${origin}/v1/playbooks/runs/{id}/{release,dismiss,retry}`,
    `- SDKs: TypeScript (@archwayai/crm-sdk), Python (archway-crm, zero runtime deps), CLI (@archwayai/crm-cli with --format json|jsonl|yaml|pretty and --transform)`,
    '',
    `## Complete MCP Tool Catalog (${tools.length} tools)`,
  ];

  for (const t of tools) {
    const mode = t.annotations?.requiresActionLedgerWarrant
      ? 'action-ledger-warrant'
      : t.annotations?.readOnlyHint
        ? 'read-only'
        : 'write';
    lines.push(`- \`${t.name}\` (${mode}): ${t.description}`);
  }

  lines.push('', `## Complete REST API Endpoints (${Object.keys(openapiPaths).length} paths)`);
  for (const [pathKey, methods] of Object.entries(openapiPaths)) {
    for (const [method, meta] of Object.entries(methods)) {
      lines.push(`- \`${method.toUpperCase()} ${pathKey}\`: ${meta.summary ?? ''}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
