import {
  applyFieldBackfillJobSchema,
  askRequestV24Schema,
  askSchemaProposalSchema,
  clipperUpsertRequestSchema,
  createFieldBackfillJobSchema,
  enrichBatchRequestSchema,
  enrichmentPolicyUpsertSchema,
  enrichmentProviderSlugSchema,
  gtmOriginBucketSchema,
  reindexEmbeddingsRequestSchema,
  semanticSourceKindSchema,
  slackNotifyRequestSchema,
  ssoProviderUpsertSchema,
  teamUpsertSchema,
  territoryRuleUpsertSchema,
  type ApplyFieldBackfillJobRequest,
  type AskRequestV24,
  type AskSchemaProposal,
  type ClipperUpsertRequest,
  type CreateFieldBackfillJobRequest,
  type EnrichmentPolicyUpsert,
  type SemanticSourceKind,
  type SlackNotifyRequest,
  type SsoProviderUpsert,
  type TeamUpsert,
  type TerritoryRuleUpsert,
} from '@archwayai/crm-contracts';
import { CrmDomainError, type ActorContext } from '@archwayai/crm-db';
// Type-only, so index.ts can import this module without a runtime cycle.
import type { McpToolDefinition } from './index.js';
import { computeCanonicalInputDigest, type ActionLedgerPort } from './ledger.js';

const SECRET_REF = {
  type: 'string',
  description: 'A secret reference such as connect:<profile>/<binding> or env:NAME. Never a raw credential.',
};
const SOURCE_KINDS = { type: 'array', items: { type: 'string', enum: semanticSourceKindSchema.options } };
const WARRANT_TOKEN = {
  type: 'string',
  description: 'Action Ledger war_v1 warrant. Omit it on the first call to request approval.',
};

export const CRM_V24_MCP_TOOLS: McpToolDefinition[] = [
  // =========================================================================
  // ASK WORKSPACE, SCHEMA EVOLUTION & FIELD BACKFILL
  // =========================================================================
  {
    name: 'crm_ask_v2',
    description: 'Ask a grounded question in a multi-turn thread. Returns a cited answer, tool traces, table and chart artifacts, proposed actions, and proposed schema fields. Pass thread_id to continue a thread.',
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', minLength: 1, maxLength: 4000 },
        thread_id: { type: 'string', format: 'uuid' },
        route_context: { type: 'string', maxLength: 200 },
        record_object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
        enable_tools: { type: 'boolean' },
      },
      required: ['question'],
    },
  },
  {
    name: 'crm_list_ask_threads',
    description: "List the calling actor's Ask threads, most recent first.",
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'crm_apply_schema_field',
    description: 'Add a field to an object in the workspace config, such as one proposed by crm_ask_v2, and optionally start a propose-only backfill. Human admins only.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object_slug: { type: 'string' },
        field_slug: { type: 'string' },
        label: { type: 'string' },
        field_type: { type: 'string', enum: askSchemaProposalSchema.shape.field_type.options },
        options: { type: 'array', items: { type: 'string' }, maxItems: 40 },
        run_backfill: { type: 'boolean' },
        backfill_prompt: { type: 'string', maxLength: 1000 },
      },
      required: ['object_slug', 'field_slug'],
    },
  },
  {
    name: 'crm_run_field_backfill',
    description: "Extract a field's value from linked emails, transcripts, and notes across many records. mode=propose (default) only stores proposals. mode=apply writes to records and requires an Action Ledger warrant.",
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        object_slug: { type: 'string' },
        field_slug: { type: 'string' },
        prompt: { type: 'string', minLength: 3, maxLength: 2000 },
        filter_ast: { type: 'object', description: 'crm-kernel Filter AST that limits the target records.' },
        mode: { type: 'string', enum: ['propose', 'apply'] },
        max_records: { type: 'integer', minimum: 1, maximum: 250 },
        warrant_token: WARRANT_TOKEN,
      },
      required: ['object_slug', 'field_slug', 'prompt'],
    },
  },
  {
    name: 'crm_apply_field_backfill',
    description: "Write a backfill job's stored proposals to their records. Bulk mutation gated by Archway Action Ledger.",
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', format: 'uuid' },
        record_ids: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 250 },
        min_confidence: { type: 'number', minimum: 0, maximum: 1 },
        warrant_token: WARRANT_TOKEN,
      },
      required: ['job_id'],
    },
  },

  // =========================================================================
  // SEMANTIC EMBEDDINGS
  // =========================================================================
  {
    name: 'crm_search_semantic',
    description: 'Search records, activities, transcripts, emails, notes, memories, and documents by meaning using dense embeddings. Returns ranked previews with similarity scores.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1 },
        source_kinds: SOURCE_KINDS,
        object_slug: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['query'],
    },
  },
  {
    name: 'crm_reindex_embeddings',
    description: 'Re-embed recent CRM content for crm_search_semantic, optionally limited to some source kinds.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        source_kinds: SOURCE_KINDS,
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
    },
  },

  // =========================================================================
  // SLACK
  // =========================================================================
  {
    name: 'crm_send_slack_notification',
    description: 'Post a deal alert, approval card, digest, or test message to the connected Slack workspace. Pass dedupe_key to avoid repeat posts.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        event_kind: { type: 'string', enum: slackNotifyRequestSchema.shape.event_kind.removeDefault().options },
        channel_id: { type: 'string' },
        headline: { type: 'string', minLength: 1, maxLength: 200 },
        body_markdown: { type: 'string', minLength: 1, maxLength: 4000 },
        related_object_slug: { type: 'string' },
        related_record_id: { type: 'string', format: 'uuid' },
        proposal_id: { type: 'string', format: 'uuid' },
        dedupe_key: { type: 'string', maxLength: 160 },
      },
      required: ['headline', 'body_markdown'],
    },
  },
  {
    name: 'crm_send_meeting_prep_slack',
    description: 'Post an existing Meeting Prep brief to the connected Slack workspace. Create the brief first with crm_generate_meeting_prep.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        prep_id: { type: 'string', format: 'uuid' },
      },
      required: ['prep_id'],
    },
  },

  // =========================================================================
  // ENRICHMENT & RELATIONSHIP INTELLIGENCE
  // =========================================================================
  {
    name: 'crm_manage_enrichment_policy',
    description: 'Get or replace the always-on enrichment policy: triggers, refresh window, and provider waterfall. Updates are for human admins only.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'update'] },
        policy: {
          type: 'object',
          description: 'Required for update. Omitted settings return to their defaults.',
          properties: {
            auto_enrich_on_create: { type: 'boolean' },
            auto_enrich_on_capture: { type: 'boolean' },
            refresh_after_days: { type: 'integer', minimum: 1, maximum: 365 },
            provider_order: {
              type: 'array',
              items: { type: 'string', enum: enrichmentProviderSlugSchema.options },
              minItems: 1,
              maxItems: 8,
            },
            providers_config: {
              type: 'object',
              description: 'Settings keyed by provider slug.',
              additionalProperties: {
                type: 'object',
                properties: {
                  enabled: { type: 'boolean' },
                  credential_ref: SECRET_REF,
                  endpoint_url: { type: 'string', format: 'uri' },
                  field_map: { type: 'object', additionalProperties: { type: 'string' } },
                },
              },
            },
          },
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'crm_enrich_batch',
    description: 'Run the enrichment waterfall on up to 50 records. Writes the found fields unless apply_fields=false. Writing is a bulk mutation gated by Archway Action Ledger.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        object_slug: { type: 'string' },
        record_ids: { type: 'array', items: { type: 'string', format: 'uuid' }, minItems: 1, maxItems: 50 },
        apply_fields: { type: 'boolean' },
        warrant_token: WARRANT_TOKEN,
      },
      required: ['object_slug', 'record_ids'],
    },
  },
  {
    name: 'crm_get_relationships',
    description: 'List relationship strength scores and warm-intro connections for companies and people, or get the score for one record.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object_slug: { type: 'string', enum: ['company', 'person'], description: 'Required with record_id.' },
        record_id: { type: 'string', format: 'uuid' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: 'crm_recompute_relationships',
    description: 'Recompute relationship strength scores for the workspace from recent emails, meetings, and calls.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },

  // =========================================================================
  // CLIPPER
  // =========================================================================
  {
    name: 'crm_clip_upsert',
    description: 'Create or update a company, a person, or both from a web page, LinkedIn profile, or email thread, matching on domain and email. A match keeps its stored names. A note is logged on the person, or on the company when there is no person. Does not enrich (use crm_enrich_record). Pass at least one of company and person.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        source_url: { type: 'string', format: 'uri' },
        source_kind: { type: 'string', enum: clipperUpsertRequestSchema.shape.source_kind.removeDefault().options },
        origin_bucket: { type: 'string', enum: gtmOriginBucketSchema.options },
        person: {
          type: 'object',
          properties: {
            first_name: { type: 'string' },
            last_name: { type: 'string' },
            full_name: { type: 'string' },
            email: { type: 'string', format: 'email' },
            title: { type: 'string' },
            linkedin_url: { type: 'string', format: 'uri' },
          },
        },
        company: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            domain: { type: 'string' },
            industry: { type: 'string' },
            linkedin_url: { type: 'string', format: 'uri' },
          },
          required: ['name'],
        },
        note: { type: 'string', maxLength: 4000 },
        auto_enrich: { type: 'boolean' },
      },
      required: ['source_url'],
    },
  },

  // =========================================================================
  // ENTERPRISE ADMIN
  // =========================================================================
  {
    name: 'crm_manage_territories',
    description: 'List, upsert, or delete territory assignment rules, or evaluate which rule a record matches. Upsert and delete are for human admins only.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'upsert', 'delete', 'evaluate'] },
        object_slug: {
          type: 'string',
          enum: ['company', 'person', 'deal'],
          description: 'Filters list. Selects the rules for evaluate (default company).',
        },
        slug: { type: 'string', description: 'Required for delete.' },
        rule: {
          type: 'object',
          description: 'Required for upsert.',
          properties: {
            slug: { type: 'string' },
            name: { type: 'string' },
            priority: { type: 'integer', minimum: 1, maximum: 10000 },
            enabled: { type: 'boolean' },
            object_slug: { type: 'string', enum: ['company', 'person', 'deal'] },
            conditions: {
              type: 'object',
              properties: {
                industries: { type: 'array', items: { type: 'string' } },
                domains_suffix: { type: 'array', items: { type: 'string' } },
                currencies: { type: 'array', items: { type: 'string' } },
                min_amount_cents: { type: 'integer', minimum: 0 },
                max_amount_cents: { type: 'integer', minimum: 0 },
                min_arr_cents: { type: 'integer', minimum: 0 },
                regions: { type: 'array', items: { type: 'string' } },
                lifecycle_stages: { type: 'array', items: { type: 'string' } },
              },
            },
            assign_team_id: { type: 'string', format: 'uuid' },
            assign_owner_id: { type: 'string' },
            round_robin_actors: { type: 'array', items: { type: 'string' } },
          },
          required: ['slug', 'name'],
        },
        record: { type: 'object', description: 'Record fields to test. Required for evaluate.' },
        commit_cursor: { type: 'boolean', description: 'On evaluate, also advance the round-robin position.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'crm_manage_teams_sso_scim',
    description: 'List, upsert, or delete sales teams and SSO providers, list SCIM users, and list or revoke SCIM tokens. Writes and SCIM token actions are for human admins only. SCIM tokens cannot be created here because the secret would enter the model context.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list_teams',
            'upsert_team',
            'delete_team',
            'list_sso_providers',
            'upsert_sso_provider',
            'delete_sso_provider',
            'list_scim_tokens',
            'revoke_scim_token',
            'list_scim_users',
          ],
        },
        slug: { type: 'string', description: 'Required for delete_team and delete_sso_provider.' },
        token_id: { type: 'string', format: 'uuid', description: 'Required for revoke_scim_token.' },
        team: {
          type: 'object',
          description: 'Required for upsert_team.',
          properties: {
            slug: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            parent_team_id: { type: 'string', format: 'uuid' },
            manager_actor_id: { type: 'string' },
            members: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  user_id: { type: 'string' },
                  member_role: { type: 'string', enum: ['member', 'lead', 'manager'] },
                },
                required: ['user_id'],
              },
            },
          },
          required: ['slug', 'name'],
        },
        sso_provider: {
          type: 'object',
          description: 'Required for upsert_sso_provider.',
          properties: {
            slug: { type: 'string' },
            protocol: { type: 'string', enum: ['saml', 'oidc'] },
            display_name: { type: 'string' },
            issuer_url: { type: 'string', format: 'uri' },
            sso_url: { type: 'string', format: 'uri' },
            client_id: { type: 'string' },
            client_credential_ref: SECRET_REF,
            certificate_fingerprint_sha256: { type: 'string' },
            domains: { type: 'array', items: { type: 'string' } },
            default_role: { type: 'string', enum: ['admin', 'manager', 'rep', 'read_only'] },
            jit_provisioning: { type: 'boolean' },
            enabled: { type: 'boolean' },
          },
          required: ['slug', 'protocol', 'display_name', 'issuer_url', 'sso_url'],
        },
      },
      required: ['action'],
    },
  },
];

const V24_TOOL_NAMES = new Set(CRM_V24_MCP_TOOLS.map((t) => t.name));

export interface ApplySchemaFieldInput {
  object_slug: string;
  field_slug: string;
  label: string;
  field_type: AskSchemaProposal['field_type'];
  options?: string[];
  run_backfill: boolean;
  backfill_prompt?: string;
}

export type ManageEnrichmentPolicyInput =
  | { action: 'get' }
  | { action: 'update'; policy: EnrichmentPolicyUpsert };

export type ManageTerritoriesInput =
  | { action: 'list'; object_slug?: TerritoryRuleUpsert['object_slug'] }
  | { action: 'upsert'; rule: TerritoryRuleUpsert }
  | { action: 'delete'; slug: string }
  | {
      action: 'evaluate';
      object_slug: TerritoryRuleUpsert['object_slug'];
      record: Record<string, unknown>;
      commit_cursor: boolean;
    };

export type ManageTeamsSsoScimInput =
  | { action: 'list_teams' | 'list_sso_providers' | 'list_scim_tokens' | 'list_scim_users' }
  | { action: 'upsert_team'; team: TeamUpsert }
  | { action: 'delete_team' | 'delete_sso_provider'; slug: string }
  | { action: 'upsert_sso_provider'; provider: SsoProviderUpsert }
  | { action: 'revoke_scim_token'; token_id: string };

/**
 * Callbacks receive validated input. handleV24McpTool has already enforced the read-only, shadow-mode,
 * human-admin, and Action Ledger rules by the time it calls one.
 */
export interface CrmMcpV24Runtime {
  /** Needed by the bulk writes. Without it they fail closed. */
  ledger?: ActionLedgerPort;
  askV2?: (ctx: ActorContext, input: AskRequestV24) => Promise<unknown>;
  listAskThreads?: (ctx: ActorContext, opts: { limit?: number }) => Promise<unknown>;
  applySchemaField?: (ctx: ActorContext, input: ApplySchemaFieldInput) => Promise<unknown>;
  runFieldBackfill?: (ctx: ActorContext, input: CreateFieldBackfillJobRequest) => Promise<object>;
  applyFieldBackfill?: (ctx: ActorContext, jobId: string, input: ApplyFieldBackfillJobRequest) => Promise<object>;
  searchSemantic?: (
    ctx: ActorContext,
    input: { query: string; source_kinds?: SemanticSourceKind[]; object_slug?: string; limit?: number },
  ) => Promise<unknown>;
  reindexEmbeddings?: (
    ctx: ActorContext,
    input: { source_kinds?: SemanticSourceKind[]; limit: number },
  ) => Promise<unknown>;
  sendSlackNotification?: (ctx: ActorContext, input: SlackNotifyRequest) => Promise<unknown>;
  sendMeetingPrepSlack?: (ctx: ActorContext, prepId: string) => Promise<unknown>;
  manageEnrichmentPolicy?: (ctx: ActorContext, input: ManageEnrichmentPolicyInput) => Promise<unknown>;
  enrichBatch?: (
    ctx: ActorContext,
    objectSlug: string,
    input: { record_ids: string[]; apply_fields: boolean },
  ) => Promise<object>;
  getRelationships?: (
    ctx: ActorContext,
    input: { object_slug?: 'company' | 'person'; record_id?: string; limit?: number },
  ) => Promise<unknown>;
  recomputeRelationships?: (ctx: ActorContext) => Promise<unknown>;
  clipUpsert?: (ctx: ActorContext, input: ClipperUpsertRequest) => Promise<unknown>;
  manageTerritories?: (ctx: ActorContext, input: ManageTerritoriesInput) => Promise<unknown>;
  /**
   * For `upsert_sso_provider`, the callback must run `validateSsoProviderUrls` from crm-workers, as
   * POST /v1/admin/sso does. This package cannot depend on crm-workers, so the check is not done here.
   */
  manageTeamsSsoScim?: (ctx: ActorContext, input: ManageTeamsSsoScimInput) => Promise<unknown>;
}

function assertConfigured<T>(callback: T, toolName: string): asserts callback is NonNullable<T> {
  if (!callback) {
    throw new CrmDomainError(501, 'V24_TOOL_NOT_CONFIGURED', `MCP tool '${toolName}' is not enabled on this server`);
  }
}

/** Checked per call because the manage tools mix reads and writes. */
function assertCanMutate(ctx: ActorContext, toolName: string): void {
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot invoke mutating tool '${toolName}'`);
  }
  if (ctx.agentPrincipal?.autonomyRung === 'shadow_mode') {
    throw new CrmDomainError(
      403,
      'SHADOW_MODE_ONLY',
      `Agent principal '${ctx.agentPrincipal.slug}' is in shadow_mode and cannot execute mutating tool '${toolName}'. Invoke crm_simulate_action, crm_queue_proposal, or crm_log_handoff instead, or graduate autonomy_rung.`,
    );
  }
}

/** The same rule as assertHumanAdmin in the v2.4 REST routes. */
function assertHumanAdmin(ctx: ActorContext, action: string): void {
  if (ctx.role !== 'admin' || ctx.agentPrincipal) {
    throw new CrmDomainError(403, 'FORBIDDEN', `Only human admins can ${action}`);
  }
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = typeof args[key] === 'string' ? args[key].trim() : '';
  if (!value) throw new CrmDomainError(422, 'INVALID_REQUEST', `${key} is required`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  return typeof args[key] === 'string' && args[key] ? args[key] : undefined;
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  return typeof args[key] === 'number' ? args[key] : undefined;
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  const match = allowed.find((v) => v === value);
  if (!match) throw new CrmDomainError(422, 'INVALID_REQUEST', `${key} must be one of: ${allowed.join(', ')}`);
  return match;
}

/**
 * Runs a bulk mutation under a verified Action Ledger warrant. Without a warrant it proposes the
 * action, and returns the approval link when a human has to decide.
 */
async function runWithWarrant(
  runtime: CrmMcpV24Runtime,
  ctx: ActorContext,
  toolName: string,
  warrantToken: unknown,
  proposal: { action: string; target: string; input: Record<string, unknown> },
  execute: () => Promise<object>,
): Promise<Record<string, unknown>> {
  const { ledger } = runtime;
  if (!ledger) {
    throw new CrmDomainError(
      403,
      'LEDGER_REQUIRED',
      `Bulk mutation '${toolName}' fails closed when Action Ledger is not configured`,
    );
  }

  const inputDigest = computeCanonicalInputDigest(proposal.input);
  let token = typeof warrantToken === 'string' ? warrantToken : '';
  if (!token) {
    // The date lets the same bulk run be requested again on a later day.
    const day = new Date().toISOString().slice(0, 10);
    const decision = await ledger.propose({
      ...proposal,
      subject: `org:${ctx.orgId}`,
      risk: 'high',
      idempotencyKey: `${proposal.action}:${ctx.orgId}:${day}:${inputDigest}`,
    });
    if (decision.status === 'pending_approval') {
      return {
        governed: 'pending_approval',
        actionId: decision.actionId,
        approvalUrl: decision.approvalUrl,
        next_action: `Approve in Action Ledger Cockpit or Slack, then re-invoke ${toolName} with warrant_token.`,
      };
    }
    if (decision.status === 'denied') {
      throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied ${toolName}: ${decision.reason}`);
    }
    token = decision.warrantToken;
  }

  const verified = await ledger.verifyWarrant(token, proposal.action, {
    target: proposal.target,
    subject: `org:${ctx.orgId}`,
    inputDigest,
  });
  if (!verified.valid) {
    throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? `Invalid warrant for ${toolName}`);
  }

  let result: object;
  try {
    result = await execute();
  } catch (err) {
    // A bulk run can fail after changing some records, so the outcome is not a clean 'failed'.
    await ledger.complete(verified.actionId, token, 'unknown').catch(() => {});
    throw err;
  }
  const completion = await ledger.complete(verified.actionId, token, 'succeeded', proposal.target);
  return { ...result, ledgerActionId: verified.actionId, ledgerReceiptId: completion.receiptId };
}

export async function handleV24McpTool(
  runtime: CrmMcpV24Runtime,
  ctx: ActorContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ handled: boolean; result?: unknown }> {
  if (!V24_TOOL_NAMES.has(toolName)) return { handled: false };
  return { handled: true, result: await dispatchV24Tool(runtime, ctx, toolName, args) };
}

async function dispatchV24Tool(
  runtime: CrmMcpV24Runtime,
  ctx: ActorContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (toolName) {
    case 'crm_ask_v2':
      assertConfigured(runtime.askV2, toolName);
      return runtime.askV2(ctx, askRequestV24Schema.parse(args));

    case 'crm_list_ask_threads':
      assertConfigured(runtime.listAskThreads, toolName);
      return runtime.listAskThreads(ctx, { limit: optionalNumber(args, 'limit') });

    case 'crm_apply_schema_field': {
      assertCanMutate(ctx, toolName);
      assertHumanAdmin(ctx, 'apply chat-proposed schema fields');
      assertConfigured(runtime.applySchemaField, toolName);
      const { run_backfill: runBackfill, ...rest } = args;
      const field = askSchemaProposalSchema
        .omit({ id: true, rationale: true })
        .partial({ label: true, field_type: true })
        .parse(rest);
      return runtime.applySchemaField(ctx, {
        ...field,
        label: field.label ?? field.field_slug,
        field_type: field.field_type ?? 'text',
        run_backfill: runBackfill === true,
      });
    }

    case 'crm_run_field_backfill': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.runFieldBackfill, toolName);
      const { runFieldBackfill } = runtime;
      const { warrant_token: warrantToken, ...rest } = args;
      const input = createFieldBackfillJobSchema.parse(rest);
      if (input.mode === 'propose') return runFieldBackfill(ctx, input);
      return runWithWarrant(
        runtime,
        ctx,
        toolName,
        warrantToken,
        { action: 'crm.run_field_backfill', target: `field:${input.object_slug}.${input.field_slug}`, input },
        () => runFieldBackfill(ctx, input),
      );
    }

    case 'crm_apply_field_backfill': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.applyFieldBackfill, toolName);
      const { applyFieldBackfill } = runtime;
      const { warrant_token: warrantToken, job_id: _jobId, ...rest } = args;
      const jobId = requiredString(args, 'job_id');
      const input = applyFieldBackfillJobSchema.parse(rest);
      return runWithWarrant(
        runtime,
        ctx,
        toolName,
        warrantToken,
        { action: 'crm.apply_field_backfill', target: `field_backfill_job:${jobId}`, input: { job_id: jobId, ...input } },
        () => applyFieldBackfill(ctx, jobId, input),
      );
    }

    case 'crm_search_semantic':
      assertConfigured(runtime.searchSemantic, toolName);
      return runtime.searchSemantic(ctx, {
        query: requiredString(args, 'query'),
        source_kinds: reindexEmbeddingsRequestSchema.shape.source_kinds.parse(args.source_kinds),
        object_slug: optionalString(args, 'object_slug'),
        limit: optionalNumber(args, 'limit'),
      });

    case 'crm_reindex_embeddings':
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.reindexEmbeddings, toolName);
      return runtime.reindexEmbeddings(ctx, reindexEmbeddingsRequestSchema.parse(args));

    case 'crm_send_slack_notification':
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.sendSlackNotification, toolName);
      return runtime.sendSlackNotification(ctx, slackNotifyRequestSchema.parse(args));

    case 'crm_send_meeting_prep_slack':
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.sendMeetingPrepSlack, toolName);
      return runtime.sendMeetingPrepSlack(ctx, requiredString(args, 'prep_id'));

    case 'crm_manage_enrichment_policy': {
      const action = requiredString(args, 'action');
      if (action !== 'get' && action !== 'update') {
        throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'get' or 'update'");
      }
      if (action === 'update') {
        assertCanMutate(ctx, toolName);
        assertHumanAdmin(ctx, 'update enrichment waterfall policy');
      }
      assertConfigured(runtime.manageEnrichmentPolicy, toolName);
      return runtime.manageEnrichmentPolicy(
        ctx,
        action === 'get' ? { action } : { action, policy: enrichmentPolicyUpsertSchema.parse(args.policy) },
      );
    }

    case 'crm_enrich_batch': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.enrichBatch, toolName);
      const { enrichBatch } = runtime;
      const { warrant_token: warrantToken, object_slug: _objectSlug, ...rest } = args;
      const objectSlug = requiredString(args, 'object_slug');
      const input = enrichBatchRequestSchema.parse(rest);
      if (!input.apply_fields) return enrichBatch(ctx, objectSlug, input);
      return runWithWarrant(
        runtime,
        ctx,
        toolName,
        warrantToken,
        { action: 'crm.enrich_batch', target: `object:${objectSlug}`, input: { object_slug: objectSlug, ...input } },
        () => enrichBatch(ctx, objectSlug, input),
      );
    }

    case 'crm_get_relationships': {
      assertConfigured(runtime.getRelationships, toolName);
      const objectSlug = optionalEnum(args, 'object_slug', ['company', 'person']);
      const recordId = optionalString(args, 'record_id');
      if (recordId && !objectSlug) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'object_slug is required with record_id');
      }
      return runtime.getRelationships(ctx, {
        object_slug: objectSlug,
        record_id: recordId,
        limit: optionalNumber(args, 'limit'),
      });
    }

    case 'crm_recompute_relationships':
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.recomputeRelationships, toolName);
      return runtime.recomputeRelationships(ctx);

    case 'crm_clip_upsert': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.clipUpsert, toolName);
      const clip = clipperUpsertRequestSchema.parse(args);
      if (!clip.company && !clip.person) {
        throw new CrmDomainError(422, 'INVALID_CLIP', 'Clip payload must include at least a company or person');
      }
      return runtime.clipUpsert(ctx, clip);
    }

    case 'crm_manage_territories': {
      const input = parseTerritoriesInput(args);
      if (input.action === 'upsert' || input.action === 'delete') {
        assertCanMutate(ctx, toolName);
        assertHumanAdmin(ctx, 'manage territory assignment rules');
      } else if (input.action === 'evaluate' && input.commit_cursor) {
        assertCanMutate(ctx, toolName);
      }
      assertConfigured(runtime.manageTerritories, toolName);
      return runtime.manageTerritories(ctx, input);
    }

    case 'crm_manage_teams_sso_scim': {
      const input = parseTeamsSsoScimInput(args);
      const isOpenRead =
        input.action === 'list_teams' || input.action === 'list_sso_providers' || input.action === 'list_scim_users';
      if (!isOpenRead) assertHumanAdmin(ctx, 'manage teams, SSO providers, and SCIM tokens');
      assertConfigured(runtime.manageTeamsSsoScim, toolName);
      return runtime.manageTeamsSsoScim(ctx, input);
    }

    default:
      throw new CrmDomainError(404, 'UNKNOWN_TOOL', `Unknown MCP tool '${toolName}'`);
  }
}

function parseTerritoriesInput(args: Record<string, unknown>): ManageTerritoriesInput {
  const action = requiredString(args, 'action');
  const objectSlug = optionalEnum(args, 'object_slug', ['company', 'person', 'deal']);
  switch (action) {
    case 'list':
      return { action, object_slug: objectSlug };
    case 'upsert':
      return { action, rule: territoryRuleUpsertSchema.parse(args.rule) };
    case 'delete':
      return { action, slug: requiredString(args, 'slug') };
    case 'evaluate': {
      const { record } = args;
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'record is required');
      }
      return {
        action,
        object_slug: objectSlug ?? 'company',
        record: record as Record<string, unknown>,
        commit_cursor: args.commit_cursor === true,
      };
    }
    default:
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list', 'upsert', 'delete', or 'evaluate'");
  }
}

function parseTeamsSsoScimInput(args: Record<string, unknown>): ManageTeamsSsoScimInput {
  const action = requiredString(args, 'action');
  switch (action) {
    case 'list_teams':
    case 'list_sso_providers':
    case 'list_scim_tokens':
    case 'list_scim_users':
      return { action };
    case 'upsert_team':
      return { action, team: teamUpsertSchema.parse(args.team) };
    case 'delete_team':
    case 'delete_sso_provider':
      return { action, slug: requiredString(args, 'slug') };
    case 'upsert_sso_provider':
      return { action, provider: ssoProviderUpsertSchema.parse(args.sso_provider) };
    case 'revoke_scim_token':
      return { action, token_id: requiredString(args, 'token_id') };
    default:
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        `Unsupported action '${action}'. SCIM tokens can only be created through POST /v1/admin/scim/tokens`,
      );
  }
}
