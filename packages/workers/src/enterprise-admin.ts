import {
  isPrivateOrBlockedHost,
  type ScimUserRow,
  type TeamWithMembersRow,
  type TerritoryRuleRow,
} from '@archwayai/crm-db';

export interface TerritoryEvaluationResult {
  matched_rule: TerritoryRuleRow | null;
  assign_team_id: string | null;
  assign_owner_id: string | null;
  next_round_robin_cursor: number | null;
}

export interface ConnectorCatalogTemplate {
  readonly slug: string;
  readonly name: string;
  readonly category: 'billing' | 'engineering' | 'messaging' | 'cdp' | 'support' | 'warehouse';
  readonly integration_mode: 'native' | 'mcp' | 'webhook_recipe' | 'export_recipe';
  readonly transport: 'webhook' | 'mcp' | 'slack_app' | 'api_sync';
  readonly auth_kind: 'hmac_webhook' | 'bearer_secret_ref' | 'slack_bot' | 'oauth2';
  readonly description: string;
  readonly default_endpoint: string;
  readonly docs_url: string;
  readonly sample_events: readonly string[];
  readonly setup_steps: readonly string[];
}

export const CRM_CONNECTOR_CATALOG: readonly ConnectorCatalogTemplate[] = [
  {
    slug: 'stripe',
    name: 'Stripe Billing & Checkout (Native Webhook)',
    category: 'billing',
    integration_mode: 'native',
    transport: 'webhook',
    auth_kind: 'hmac_webhook',
    description: 'Native Stripe-Signature HMAC-SHA256 webhook handler that settles accepted quotes and emits deal revenue events from Stripe Checkout, invoices, and PaymentIntents.',
    default_endpoint: '/v1/commerce/payments/webhook',
    docs_url: 'https://docs.stripe.com/webhooks',
    sample_events: ['checkout.session.completed', 'invoice.paid', 'payment_intent.succeeded'],
    setup_steps: [
      'Register your Archway CRM /v1/commerce/payments/webhook URL in Stripe Developers > Webhooks.',
      'Set STRIPE_WEBHOOK_SECRET (or CRM_STRIPE_WEBHOOK_SECRET) for native Stripe-Signature verification.',
      'Pass metadata.org_id and metadata.quote_id on Stripe Checkout sessions, invoices, or payment intents.',
    ],
  },
  {
    slug: 'linear',
    name: 'Linear Issues (Outbound MCP Connector)',
    category: 'engineering',
    integration_mode: 'mcp',
    transport: 'mcp',
    auth_kind: 'bearer_secret_ref',
    description: 'Connect Linear via outbound MCP server registration to link customer escalations and feature requests to active deals.',
    default_endpoint: 'https://mcp.linear.app/sse',
    docs_url: 'https://linear.app/docs/mcp',
    sample_events: ['issue.created', 'issue.completed', 'customer_need.linked'],
    setup_steps: [
      'Register Linear MCP in Governance > Outbound MCP Connectors.',
      'Bind a read/write $secretRef token (connect:<profile>/<binding> or env:...) for authentication.',
      'Enable Action Ledger warrant checks for issue-creation writes.',
    ],
  },
  {
    slug: 'slack',
    name: 'Slack Briefs & Interactive Approvals (Native App)',
    category: 'messaging',
    integration_mode: 'native',
    transport: 'slack_app',
    auth_kind: 'slack_bot',
    description: 'Native Slack integration delivering pre-call Meeting Prep briefs, Deal Alerts, and interactive Approve/Reject Action Ledger cards with Slack signature verification.',
    default_endpoint: '/v1/public/slack/interactions/:orgId',
    docs_url: 'https://api.slack.com/interactivity',
    sample_events: ['meeting_prep.dispatched', 'proposal.approved', 'deal.rotting_alert'],
    setup_steps: [
      'Configure bot_credential_ref and signing_secret_ref (env:CRM_SLACK_* or connect:*) in Governance > Slack.',
      'Point Slack Interactivity Request URL to /v1/public/slack/interactions/<orgId>.',
      'Assign channel IDs for Meeting Prep, Approvals, and Deal Alerts.',
    ],
  },
  {
    slug: 'segment',
    name: 'Segment (CDP Cohort Sync Webhook Recipe)',
    category: 'cdp',
    integration_mode: 'webhook_recipe',
    transport: 'api_sync',
    auth_kind: 'bearer_secret_ref',
    description: 'Webhook and reverse-ETL recipe (non-native OAuth): configure Segment or your CDP to POST cohort membership payloads to /v1/cdp/cohort-sync.',
    default_endpoint: '/v1/cdp/cohort-sync',
    docs_url: 'https://segment.com/docs/connections/destinations/',
    sample_events: ['cohort.entered', 'account.usage_spike', 'trial.activated'],
    setup_steps: [
      'Create a scoped CRM API token in Governance.',
      'Configure a Segment Webhook destination or reverse-ETL sync to POST /v1/cdp/cohort-sync.',
      'Map target list_slug and account domain fields in your destination payload.',
    ],
  },
  {
    slug: 'intercom',
    name: 'Intercom (Support Escalation Webhook Recipe)',
    category: 'support',
    integration_mode: 'webhook_recipe',
    transport: 'webhook',
    auth_kind: 'hmac_webhook',
    description: 'Inbound webhook recipe (non-native OAuth): forward P1 support ticket webhooks into /v1/estate/helpdesk/ticket to display open escalations on Record 360 and hold upsell cadences.',
    default_endpoint: '/v1/estate/helpdesk/ticket',
    docs_url: 'https://developers.intercom.com/docs/webhooks',
    sample_events: ['conversation.admin.assigned', 'ticket.priority_changed', 'ticket.closed'],
    setup_steps: [
      'Forward Intercom ticket events via a webhook relay or workflow to POST /v1/estate/helpdesk/ticket.',
      'Include account domain or contact email for deterministic company matching.',
      'Verify P1 upsell protection in Record 360 Estate Signals.',
    ],
  },
  {
    slug: 'snowflake',
    name: 'Snowflake (Warehouse NDJSON Export Recipe)',
    category: 'warehouse',
    integration_mode: 'export_recipe',
    transport: 'api_sync',
    auth_kind: 'bearer_secret_ref',
    description: 'Scheduled NDJSON export recipe (non-native connector): pull daily pipeline snapshots and audit JSONL into Snowflake or Iceberg staging tables.',
    default_endpoint: '/v1/analytics/snapshots/export.ndjson',
    docs_url: 'https://docs.snowflake.com/en/user-guide/data-load-snowpipe-auto',
    sample_events: ['snapshot.daily_exported', 'audit.jsonl_exported'],
    setup_steps: [
      'Schedule a daily pull from /v1/analytics/snapshots/export.ndjson using a read-only token.',
      'Load newline-delimited JSON into a VARIANT staging table via Snowpipe or dbt.',
      'Join company_id and deal_id with warehouse billing tables.',
    ],
  },
] as const;

function lowerStr(val: unknown): string {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

function numVal(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function getRecordRegion(record: Record<string, unknown>): string {
  const direct = lowerStr(record.region ?? record.hq_region ?? record.country);
  if (direct) return direct;
  const cf = record.custom_fields;
  if (cf && typeof cf === 'object') {
    const obj = cf as Record<string, unknown>;
    return lowerStr(obj.region ?? obj.hq_region ?? obj.country);
  }
  return '';
}

function matchesTerritoryConditions(
  conditions: Record<string, unknown>,
  record: Record<string, unknown>,
): boolean {
  const industries = Array.isArray(conditions.industries) ? conditions.industries.map(lowerStr).filter(Boolean) : [];
  if (industries.length > 0) {
    const recIndustry = lowerStr(record.industry);
    if (!recIndustry || !industries.some((ind) => recIndustry === ind || recIndustry.includes(ind))) {
      return false;
    }
  }

  const domainsSuffix = Array.isArray(conditions.domains_suffix)
    ? conditions.domains_suffix.map(lowerStr).filter(Boolean)
    : [];
  if (domainsSuffix.length > 0) {
    const domain = lowerStr(record.domain_norm ?? record.domain);
    const email = lowerStr(record.primary_email_norm ?? record.email);
    const emailDomain = email.includes('@') ? email.split('@')[1] ?? '' : '';
    const candidate = domain || emailDomain;
    if (!candidate || !domainsSuffix.some((suf) => candidate.endsWith(suf))) {
      return false;
    }
  }

  const currencies = Array.isArray(conditions.currencies) ? conditions.currencies.map(lowerStr).filter(Boolean) : [];
  if (currencies.length > 0) {
    const cur = lowerStr(record.currency);
    if (!cur || !currencies.includes(cur)) return false;
  }

  const minAmount = numVal(conditions.min_amount_cents);
  if (minAmount !== null) {
    const amount = numVal(record.amount_cents);
    if (amount === null || amount < minAmount) return false;
  }

  const maxAmount = numVal(conditions.max_amount_cents);
  if (maxAmount !== null) {
    const amount = numVal(record.amount_cents);
    if (amount === null || amount > maxAmount) return false;
  }

  const minArr = numVal(conditions.min_arr_cents);
  if (minArr !== null) {
    const arr = numVal(record.arr_cents);
    if (arr === null || arr < minArr) return false;
  }

  const regions = Array.isArray(conditions.regions) ? conditions.regions.map(lowerStr).filter(Boolean) : [];
  if (regions.length > 0) {
    const region = getRecordRegion(record);
    if (!region || !regions.some((r) => region === r || region.includes(r))) return false;
  }

  const stages = Array.isArray(conditions.lifecycle_stages)
    ? conditions.lifecycle_stages.map(lowerStr).filter(Boolean)
    : [];
  if (stages.length > 0) {
    const stage = lowerStr(record.lifecycle_stage ?? record.stage_slug);
    if (!stage || !stages.includes(stage)) return false;
  }

  return true;
}

export function evaluateTerritoryRules(
  rules: TerritoryRuleRow[],
  record: Record<string, unknown>,
): TerritoryEvaluationResult {
  const active = [...rules]
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority || a.slug.localeCompare(b.slug));

  for (const rule of active) {
    if (!matchesTerritoryConditions(rule.conditions ?? {}, record)) continue;

    if (rule.assign_owner_id) {
      return {
        matched_rule: rule,
        assign_team_id: rule.assign_team_id,
        assign_owner_id: rule.assign_owner_id,
        next_round_robin_cursor: null,
      };
    }

    if (rule.round_robin_actors.length > 0) {
      const idx = Math.abs(rule.round_robin_cursor) % rule.round_robin_actors.length;
      const picked = rule.round_robin_actors[idx] ?? null;
      return {
        matched_rule: rule,
        assign_team_id: rule.assign_team_id,
        assign_owner_id: picked,
        next_round_robin_cursor: rule.round_robin_cursor + 1,
      };
    }

    return {
      matched_rule: rule,
      assign_team_id: rule.assign_team_id,
      assign_owner_id: null,
      next_round_robin_cursor: null,
    };
  }

  return {
    matched_rule: null,
    assign_team_id: null,
    assign_owner_id: null,
    next_round_robin_cursor: null,
  };
}

export function formatScimUserResource(user: ScimUserRow, baseUrl: string): Record<string, unknown> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const parts = user.display_name.trim().split(/\s+/);
  const givenName = parts[0] ?? user.display_name;
  const familyName = parts.slice(1).join(' ');
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    id: user.id,
    externalId: user.external_id ?? undefined,
    userName: user.user_name,
    displayName: user.display_name,
    name: {
      formatted: user.display_name,
      givenName,
      familyName,
    },
    emails: [{ value: user.email, primary: true, type: 'work' }],
    active: user.active,
    roles: [{ value: user.role, primary: true }],
    groups: user.team_ids.map((id) => ({ value: id })),
    meta: {
      resourceType: 'User',
      created: user.created_at,
      lastModified: user.updated_at,
      location: `${cleanBase}/v1/scim/v2/Users/${user.id}`,
    },
  };
}

export function formatScimGroupResource(team: TeamWithMembersRow, baseUrl: string): Record<string, unknown> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
    id: team.id,
    displayName: team.name,
    externalId: team.slug,
    members: team.members.map((m) => ({
      value: m.user_id,
      display: m.user_id,
      type: m.member_role,
    })),
    meta: {
      resourceType: 'Group',
      created: team.created_at,
      lastModified: team.created_at,
      location: `${cleanBase}/v1/scim/v2/Groups/${team.id}`,
    },
  };
}

export function formatScimListResponse(
  resources: Record<string, unknown>[],
  startIndex = 1,
): Record<string, unknown> {
  return {
    schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
    totalResults: resources.length,
    startIndex: Math.max(1, startIndex),
    itemsPerPage: resources.length,
    Resources: resources,
  };
}

const VALID_ROLES = new Set(['admin', 'manager', 'rep', 'read_only']);

export function applyScimPatchOperations(
  current: { active: boolean; display_name: string; email: string; role: string },
  operations: Array<{ op: string; path?: string; value?: unknown }>,
): { active: boolean; display_name: string; email: string; role: string } {
  const next = { ...current };
  for (const rawOp of operations) {
    const op = String(rawOp.op ?? '').toLowerCase();
    if (op !== 'replace' && op !== 'add') continue;
    const path = String(rawOp.path ?? '').trim().toLowerCase();
    const val = rawOp.value;

    if (!path && val && typeof val === 'object' && !Array.isArray(val)) {
      const obj = val as Record<string, unknown>;
      if (typeof obj.active === 'boolean') next.active = obj.active;
      if (typeof obj.displayName === 'string' && obj.displayName.trim()) next.display_name = obj.displayName.trim();
      if (typeof obj.email === 'string' && obj.email.includes('@')) next.email = obj.email.trim().toLowerCase();
      if (typeof obj.role === 'string' && VALID_ROLES.has(obj.role)) next.role = obj.role;
      continue;
    }

    if (path === 'active') {
      if (typeof val === 'boolean') next.active = val;
      else if (val === 'true' || val === 'false') next.active = val === 'true';
    } else if (path === 'displayname' || path === 'name.formatted') {
      if (typeof val === 'string' && val.trim()) next.display_name = val.trim();
    } else if (path === 'emails' || path.startsWith('emails[')) {
      if (typeof val === 'string' && val.includes('@')) {
        next.email = val.trim().toLowerCase();
      } else if (Array.isArray(val) && val[0] && typeof (val[0] as Record<string, unknown>).value === 'string') {
        next.email = String((val[0] as Record<string, unknown>).value).trim().toLowerCase();
      }
    } else if (path === 'roles' || path === 'role') {
      if (typeof val === 'string' && VALID_ROLES.has(val)) {
        next.role = val;
      } else if (Array.isArray(val) && val[0] && typeof (val[0] as Record<string, unknown>).value === 'string') {
        const candidate = String((val[0] as Record<string, unknown>).value);
        if (VALID_ROLES.has(candidate)) next.role = candidate;
      }
    }
  }
  return next;
}

export function validateSsoProviderUrls(input: {
  issuer_url: string;
  sso_url: string;
}): { valid: boolean; reason?: string } {
  for (const [label, raw] of [
    ['issuer_url', input.issuer_url],
    ['sso_url', input.sso_url],
  ] as const) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return { valid: false, reason: `${label} is not a valid URL` };
    }
    if (parsed.protocol !== 'https:') {
      return { valid: false, reason: `${label} must use HTTPS` };
    }
    if (parsed.username || parsed.password) {
      return { valid: false, reason: `${label} must not embed credentials` };
    }
    if (isPrivateOrBlockedHost(parsed.hostname)) {
      return { valid: false, reason: `${label} points to a private or blocked host` };
    }
  }
  return { valid: true };
}
