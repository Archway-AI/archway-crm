import {
  claimAgentLeaseSchema,
  classifyReplyRequestSchema,
  compositeRequestSchema,
  createAccountMemorySchema,
  createActivityRequestSchema,
  createDealDocumentSchema,
  upsertEmailTemplateSchema,
  createLinkRequestSchema,
  createPortalTokenRequestSchema,
  createQuoteRequestSchema,
  createTaskRequestSchema,
  customAnalyticsQuerySchema,
  enrollCadenceRequestSchema,
  enrichRecordRequestSchema,
  extractTemplateVariables,
  hybridSearchRequestSchema,
  logAgentRunSchema,
  parseNaturalLanguageFilter,
  priceQuotePreviewSchema,
  queueAgentProposalRequestSchema,
  RbacDeniedError,
  releaseAgentLeaseSchema,
  renderTemplateVariables,
  simulateActionRequestSchema,
} from '@archwayai/crm-contracts';
import { mintSignedPortalToken, verifySignedPortalToken } from '@archwayai/crm-contracts/server';
import {
  CRM_V24_MCP_TOOLS,
  handleV24McpTool,
  type CrmMcpV24Runtime,
} from './v24-tools.js';
import {
  CRM_V25_PIPELINE_MCP_TOOLS,
  handleV25PipelineMcpTool,
  type V25PipelineToolRuntime,
} from './v25-pipeline-tools.js';
import {
  CrmDomainError,
  type ActorContext,
  type CrmPhase2Repository,
  type CrmRepository,
  type HybridSearchObjectSlug,
  type SimulationInput,
} from '@archwayai/crm-db';
import { initKernel, type CursorSpec, type FilterNode, type SortSpec } from '@archwayai/crm-kernel-wasm';
import {
  buildQuoteProposalEmail,
  buildSignedRecordReplyTo,
  type QuoteEmailLineItem,
  type TransactionalMailTransport,
} from '@archwayai/crm-mail';
import {
  buildQuoteIssueWarrantBinding,
  buildRecordUpdateWarrantBinding,
  buildWarrantBinding,
  type ActionLedgerPort,
} from './ledger.js';
import { zodToJsonSchema, zodToMcpInputSchema } from './schema.js';

export * from './ledger.js';
export * from './local-ledger.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: {
    readOnlyHint: boolean;
    idempotentHint: boolean;
    destructiveHint: boolean;
    requiresActionLedgerWarrant?: boolean;
  };
  inputSchema: Record<string, unknown>;
}

export const CRM_MCP_TOOLS: McpToolDefinition[] = [
  // =========================================================================
  // READ-ONLY INTELLIGENCE & CONTEXT TOOLS (9)
  // =========================================================================
  {
    name: 'crm_query_records',
    description: 'Query standard or custom CRM objects using a validated crm-kernel Filter AST (zero raw SQL). Supports keyset cursor pagination (pass prior nextCursor as cursor) and compact=true or fields=[...] to minimize context tokens.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        filter: { type: ['object', 'null'] },
        sort: {
          type: ['object', 'null'],
          properties: {
            field: { type: 'string' },
            dir: { type: 'string', enum: ['asc', 'desc'] },
          },
          required: ['field', 'dir'],
          additionalProperties: false,
        },
        cursor: {
          type: ['object', 'null'],
          description: 'Keyset pagination cursor returned as nextCursor by a previous page ({ sort_value, record_id }).',
          properties: {
            sort_value: {
              type: ['string', 'number', 'boolean', 'null'],
              description: 'Active sort field value of the last row on the previous page (or null for NULLS LAST rows).',
            },
            record_id: {
              type: 'string',
              format: 'uuid',
              description: 'UUID of the last row on the previous page (tie-breaker).',
            },
          },
          required: ['sort_value', 'record_id'],
          additionalProperties: false,
        },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        compact: { type: 'boolean' },
        fields: { type: 'array', items: { type: 'string' } },
      },
      required: ['object'],
    },
  },
  {
    name: 'crm_get_record',
    description: 'Fetch a single CRM record by ID, transparently resolving merge redirects.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        id: { type: 'string', format: 'uuid' },
      },
      required: ['object', 'id'],
    },
  },
  {
    name: 'crm_get_record_history',
    description: 'Fetch unlimited per-property field change history and Action Ledger receipts for a record.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        id: { type: 'string', format: 'uuid' },
        field: { type: 'string' },
      },
      required: ['object', 'id'],
    },
  },
  {
    name: 'crm_score_dedupe',
    description: 'Deterministically score whether two CRM contacts/companies are duplicates.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        a_name: { type: 'string' },
        b_name: { type: 'string' },
        a_domain: { type: 'string' },
        b_domain: { type: 'string' },
        a_email: { type: 'string' },
        b_email: { type: 'string' },
      },
      required: ['a_name', 'b_name'],
    },
  },
  {
    name: 'crm_get_today_briefing',
    description: 'Fetch the calm Today action briefing: open pipeline totals, pending quote decisions, rotting deals, open tasks, upcoming bookings, and recent agent/flow awareness.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_get_pipeline_board',
    description: 'Fetch a pipeline board with stages, Stage-Gate Blueprint specs, rotting SLAs, integer-cents raw/weighted totals, and open deals.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pipeline_slug: { type: 'string' },
      },
    },
  },
  {
    name: 'crm_get_360_context',
    description: 'Fetch full 360 context for any Company, Person, Deal, or custom object: record, links, buying committee, related records, quotes, activities, tasks, history, and relationship score.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        id: { type: 'string', format: 'uuid' },
      },
      required: ['object', 'id'],
    },
  },
  {
    name: 'crm_compile_nl_filter',
    description: 'Deterministically compile a natural-language query into a validated crm-kernel Filter AST, sort spec, and removable filter chips.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['object', 'query'],
    },
  },
  {
    name: 'crm_get_meeting_brief',
    description: 'Assemble a pre-meeting brief combining CRM 360 context, open tasks, rotting alerts, and Archway Estate signals (Commerce, Subscriptions, Helpdesk).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        id: { type: 'string', format: 'uuid' },
      },
      required: ['object', 'id'],
    },
  },
  {
    name: 'crm_hybrid_search',
    description: 'Run tenant-isolated hybrid Full-Text + Trigram + Semantic RRF search across deals, companies, people, activities/transcripts, and quotes.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(hybridSearchRequestSchema),
  },
  {
    name: 'crm_simulate_action',
    description: 'Zero-write Agent Simulation & Dry-Run Sandbox: previews Stage-Gate Blueprint violations, integer-cents forecast deltas, merge blast radius, Action Ledger dry-run policy verdict, and RFC 8785 simulation_digest.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(simulateActionRequestSchema),
  },
  {
    name: 'crm_get_forecast',
    description: 'Fetch quarterly revenue forecast rollup (Commit, Best Case, Pipeline, Closed Won) with multi-currency FX conversion and rep quota attainment.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        quarter: { type: 'string', description: 'Fiscal quarter such as 2026-Q4' },
        currency: { type: 'string', pattern: '^[A-Z]{3}$', description: '3-letter base currency code (default USD)' },
      },
    },
  },
  {
    name: 'crm_list_deal_memories',
    description: 'Fetch institutional deal and account memories (objections, concessions, competitors, commitments, stakeholder preferences, enrichments).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
        category: {
          type: 'string',
          enum: ['objection', 'concession', 'competitor', 'commitment', 'stakeholder_preference', 'enrichment'],
        },
      },
    },
  },
  {
    name: 'crm_price_quote_preview',
    description: 'Compute deterministic integer-cents CPQ quote pricing using org product catalog, price books, volume tiers, and BigInt FX conversion (zero writes).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(priceQuotePreviewSchema),
  },
  {
    name: 'crm_list_playbooks',
    description: 'List active declarative CRM playbooks and recent idempotent execution runs.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'crm_list_agent_runs',
    description: 'Read shared cross-bot run traces and handoffs (filterable by agent_slug, handoff_to_agent, or record_id) so multiple bots coordinate cleanly.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        agent_slug: { type: 'string' },
        handoff_to_agent: { type: 'string' },
        object_slug: { type: 'string' },
        record_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'crm_list_catalog_and_calendars',
    description: 'Fetch org CPQ products, price books, FX rates, and active calendar working-hours rules in one read-only call.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_list_integrations',
    description: 'Inspect Google Workspace and Microsoft 365 OAuth provider readiness, Archway Connect broker status, sealed vault bindings, rep mailboxes (signed BCC ingestion addresses redacted for agent principals), and connected calendars without exposing any credentials.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_sync_mailbox',
    description: 'Trigger an on-demand Lane 1 privacy-tier sync for a connected Gmail or Microsoft 365 rep mailbox via the sealed OAuth token broker and classify inbound buyer replies.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        mailbox_id: { type: 'string', description: 'UUID of the connected rep mailbox to sync' },
      },
      required: ['mailbox_id'],
    },
  },
  {
    name: 'crm_list_saved_views',
    description: 'List named team Directory views (filters, sort specs, and visible column layouts) for standard or custom CRM objects.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object_slug: { type: 'string', description: 'Optional object slug filter (company, person, deal, or custom object)' },
      },
    },
  },
  {
    name: 'crm_scan_duplicates',
    description: 'Scan active companies or people using the Rust crm-kernel fuzzy deduplication scorer to identify candidate duplicate pairs before proposing governed merges.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string', enum: ['company', 'person'] },
        min_score_bps: { type: 'integer', minimum: 1000, maximum: 10000, description: 'Minimum fuzzy match threshold in basis points (default 6500 = 65%)' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['object'],
    },
  },
  {
    name: 'crm_list_inbox_threads',
    description: 'Read unified inbound and outbound team email threads grouped by CRM deal, person, or company.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['all', 'inbound', 'outbound'], description: 'Optional direction filter on latest message' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'crm_get_revenue_report',
    description: 'Fetch an executive revenue analytics bundle combining pipeline totals, stage conversion funnel, quarterly commit forecast, rep quota attainment, and multi-touch channel attribution.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        quarter: { type: 'string', description: 'Optional fiscal quarter such as 2026-Q4' },
        currency: { type: 'string', description: 'Optional 3-letter ISO currency filter such as USD' },
      },
    },
  },
  {
    name: 'crm_manage_email_templates',
    description: 'List, create/update, delete, or deterministically render reusable {{variable}} email templates for follow-ups, quote sends, and renewals.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'upsert', 'render', 'delete'] },
        ...(zodToJsonSchema(upsertEmailTemplateSchema).properties as Record<string, unknown>),
        variables: { type: 'object', description: 'Key-value merge map when action=render' },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'list' },
            category: { type: 'string', enum: ['follow_up', 'quote_send', 'intro', 'renewal', 'onboarding', 'other'] },
          },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'upsert' },
            ...(zodToJsonSchema(upsertEmailTemplateSchema).properties as Record<string, unknown>),
          },
          required: ['action', ...(zodToJsonSchema(upsertEmailTemplateSchema).required as string[])],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'render' },
            slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' },
            variables: { type: 'object' },
          },
          required: ['action', 'slug'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'delete' },
            slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' },
          },
          required: ['action', 'slug'],
        },
      ],
    },
  },
  {
    name: 'crm_run_custom_analytics',
    description: 'Execute a bounded, zero-raw-SQL crm-kernel aggregate query (count, sum_amount_cents, avg_amount_cents, sum_arr_cents, win_rate) grouped by standard, joined, or custom fields under FORCE RLS and RBAC hidden-field checks.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(customAnalyticsQuerySchema),
  },
  {
    name: 'crm_list_rbac_policies',
    description: 'Inspect configured custom human RBAC policies (object access, hidden fields, read-only fields, row scope) and effective caller permissions.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_list_playbook_rules',
    description: 'Inspect declarative When -> If Filter AST -> Do Action automation rules and saved custom report widgets configured in the workspace.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_get_estate_signals',
    description: 'Fetch live Archway Estate revenue graph signals (Commerce GMV, Subscription MRR & churn risk, open Helpdesk P1 tickets with automatic upsell guard, and Campaign touches) for any deal, company, or person.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
      },
      required: ['object_slug', 'record_id'],
    },
  },
  {
    name: 'crm_manage_deal_room',
    description: 'Manage Buyer Deal Room 2.0 Mutual Action Plan milestones, seller Q&A comments, and sequential multi-signer chains.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list_milestones', 'upsert_milestone', 'add_comment', 'set_signers'] },
        deal_id: { type: 'string', format: 'uuid' },
        quote_id: { type: 'string', format: 'uuid' },
        milestone: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string', minLength: 1, maxLength: 240 },
            owner_side: { type: 'string', enum: ['buyer', 'seller', 'joint'] },
            owner_name: { type: ['string', 'null'], maxLength: 160 },
            due_date: { type: ['string', 'null'], format: 'date' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
            position: { type: 'integer', minimum: 0 },
          },
          required: ['title'],
        },
        author_name: { type: 'string', maxLength: 160 },
        body_text: { type: 'string', minLength: 1, maxLength: 5000 },
        signers: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              signer_role: { type: 'string', enum: ['business', 'legal', 'finance', 'executive'] },
              signer_name: { type: 'string', minLength: 1, maxLength: 160 },
              signer_email: { type: 'string', format: 'email' },
              signing_order: { type: 'integer', minimum: 1 },
            },
            required: ['signer_name', 'signer_email'],
          },
        },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'list_milestones' },
            deal_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'deal_id'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'upsert_milestone' },
            deal_id: { type: 'string', format: 'uuid' },
            milestone: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                title: { type: 'string', minLength: 1, maxLength: 240 },
                owner_side: { type: 'string', enum: ['buyer', 'seller', 'joint'] },
                owner_name: { type: ['string', 'null'], maxLength: 160 },
                due_date: { type: ['string', 'null'], format: 'date' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
                position: { type: 'integer', minimum: 0 },
              },
              required: ['title'],
            },
          },
          required: ['action', 'deal_id', 'milestone'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'add_comment' },
            deal_id: { type: 'string', format: 'uuid' },
            quote_id: { type: 'string', format: 'uuid' },
            author_name: { type: 'string', maxLength: 160 },
            body_text: { type: 'string', minLength: 1, maxLength: 5000 },
          },
          required: ['action', 'deal_id', 'body_text'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'set_signers' },
            quote_id: { type: 'string', format: 'uuid' },
            signers: {
              type: 'array',
              maxItems: 20,
              items: {
                type: 'object',
                properties: {
                  signer_role: { type: 'string', enum: ['business', 'legal', 'finance', 'executive'] },
                  signer_name: { type: 'string', minLength: 1, maxLength: 160 },
                  signer_email: { type: 'string', format: 'email' },
                  signing_order: { type: 'integer', minimum: 1 },
                },
                required: ['signer_name', 'signer_email'],
              },
            },
          },
          required: ['action', 'quote_id', 'signers'],
        },
      ],
    },
  },
  {
    name: 'crm_run_deal_desk_autopilot',
    description: 'Execute a closed-loop Deal Desk Autopilot recipe (pricing_objection or stale_deal_rescue) respecting policy discount ceilings, buyer opt-out compliance, and /today human approval gates.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        recipe: { type: 'string', enum: ['pricing_objection', 'stale_deal_rescue'] },
        deal_id: { type: 'string', format: 'uuid' },
        person_id: { type: 'string', format: 'uuid' },
        buyer_email: { type: 'string', format: 'email' },
        requested_discount_bps: { type: 'integer', minimum: 0, maximum: 10000 },
        requested_net_terms_days: { type: 'integer', minimum: 0, maximum: 365 },
        max_auto_discount_bps: { type: 'integer', minimum: 0, maximum: 10000 },
        objection_summary: { type: 'string' },
        target_currency: { type: 'string', pattern: '^[A-Z]{3}$' },
        days_since_activity: { type: 'integer', minimum: 0 },
      },
      required: ['recipe', 'deal_id'],
      oneOf: [
        {
          type: 'object',
          properties: {
            recipe: { type: 'string', const: 'pricing_objection' },
            deal_id: { type: 'string', format: 'uuid' },
            person_id: { type: 'string', format: 'uuid' },
            buyer_email: { type: 'string', format: 'email' },
            requested_discount_bps: { type: 'integer', minimum: 0, maximum: 10000 },
            requested_net_terms_days: { type: 'integer', minimum: 0, maximum: 365 },
            max_auto_discount_bps: { type: 'integer', minimum: 0, maximum: 10000 },
            objection_summary: { type: 'string' },
            target_currency: { type: 'string', pattern: '^[A-Z]{3}$' },
          },
          required: ['recipe', 'deal_id', 'buyer_email'],
        },
        {
          type: 'object',
          properties: {
            recipe: { type: 'string', const: 'stale_deal_rescue' },
            deal_id: { type: 'string', format: 'uuid' },
            person_id: { type: 'string', format: 'uuid' },
            days_since_activity: { type: 'integer', minimum: 0 },
          },
          required: ['recipe', 'deal_id'],
        },
      ],
    },
  },
  {
    name: 'crm_ingest_provider_transcript',
    description: 'Normalize a Granola, Fireflies, Zoom, Google Meet, or Recall.ai call transcript, extract verbatim-cited MEDDPICC fields and risk flags, store deal memories, and queue Stage-Gate auto-fill proposals into /today.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['granola', 'fireflies', 'zoom', 'google_meet', 'recall_ai'] },
        deal_id: { type: 'string', format: 'uuid' },
        deal_title: { type: 'string' },
        target_stage: { type: 'string' },
        missing_stage_gate_fields: { type: 'array', items: { type: 'string' } },
        payload: { type: 'object' },
      },
      required: ['provider', 'deal_id', 'payload'],
    },
  },

  // =========================================================================
  // LOW/STANDARD-RISK AUDITED WRITE, COORDINATION & INBOX TOOLS (18)
  // =========================================================================
  {
    name: 'crm_claim_record',
    description: 'Claim an exclusive time-bounded lease on a CRM record so concurrent bots (Grok Bot, Hermes, OpenClaw, Eve) never collide on the same deal or buyer.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(claimAgentLeaseSchema),
  },
  {
    name: 'crm_release_record',
    description: 'Release an active exclusive record lease when work finishes.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(releaseAgentLeaseSchema),
  },
  {
    name: 'crm_log_handoff',
    description: 'Record a cross-bot run summary or handoff (emits crm_agent_handoff SSE/webhook event so another agent wakes up with full context).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(logAgentRunSchema),
  },
  {
    name: 'crm_manage_list_entry',
    description: 'Add, update, or remove a Contact, Company, or Deal in a Folk-style curated list.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        list_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
        action: { type: 'string', enum: ['upsert', 'remove'] },
        entry_values: { type: 'object' },
      },
      required: ['list_slug', 'record_id'],
    },
  },
  {
    name: 'crm_enroll_cadence',
    description: 'Enroll a Contact or Deal into a rep follow-up cadence (automatically stops on reply, opt-out, or deal close).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(enrollCadenceRequestSchema),
  },
  {
    name: 'crm_manage_documents',
    description: 'List or attach Deal/Account documents (W-9, MSA, SOC 2, Order Form) optionally shared in the Buyer Quote Room.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'attach'] },
        object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
        ...(zodToJsonSchema(createDealDocumentSchema).properties as Record<string, unknown>),
      },
      required: ['action', 'object_slug', 'record_id'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'list' },
            object_slug: { type: 'string' },
            record_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'object_slug', 'record_id'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'attach' },
            object_slug: { type: 'string' },
            record_id: { type: 'string', format: 'uuid' },
            ...(zodToJsonSchema(createDealDocumentSchema).properties as Record<string, unknown>),
          },
          required: [
            'action',
            'object_slug',
            'record_id',
            ...(zodToJsonSchema(createDealDocumentSchema).required as string[]),
          ],
        },
      ],
    },
  },
  {
    name: 'crm_create_record',
    description: 'Create a single Contact (person), Company (company), Deal (deal), or Custom Object record with crm-kernel validation and immutable audit trail.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        data: { type: 'object' },
      },
      required: ['object', 'data'],
    },
  },
  {
    name: 'crm_update_record',
    description: 'Update fields on a Contact, Company, Deal, or Custom Object with immutable field diff logging. Use crm_advance_deal_stage for approval-gated stage moves.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        id: { type: 'string', format: 'uuid' },
        patch: { type: 'object' },
      },
      required: ['object', 'id', 'patch'],
    },
  },
  {
    name: 'crm_queue_proposal',
    description: 'Queue a structured human-review proposal card directly into the operator /today inbox (allowed even in shadow_mode; performs zero CRM record mutations).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(queueAgentProposalRequestSchema),
  },
  {
    name: 'crm_composite',
    description: 'Execute up to 25 dependent create/upsert/update/link operations atomically in one Postgres transaction with @refId references.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(compositeRequestSchema),
  },
  {
    name: 'crm_create_task',
    description: 'Create an audited follow-up task optionally linked to a Company, Person, Deal, or custom record.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(createTaskRequestSchema),
  },
  {
    name: 'crm_log_activity',
    description: 'Log a call, meeting, note, or email activity onto a record timeline (updating last_contacted_at on people).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(createActivityRequestSchema),
  },
  {
    name: 'crm_create_link',
    description: 'Create or update a labeled record association (e.g., Buying Committee champion, economic_buyer, blocker).',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(createLinkRequestSchema),
  },
  {
    name: 'crm_create_quote',
    description: 'Draft a versioned B2B quote with integer-cents line items on a deal (surfaces as a Decision Card on /today for human/Action Ledger approval before sending).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(createQuoteRequestSchema, {
      extraProperties: {
        deal_id: { type: 'string', format: 'uuid', description: 'UUID of the deal this quote belongs to.' },
      },
      extraRequired: ['deal_id'],
    }),
  },
  {
    name: 'crm_mint_portal_link',
    description: 'Mint, list, or revoke HMAC-signed Public Portal tokens for Website Lead Forms (/apply/ with SaaS demo, agency brief, or contact presets + iframe/CORS embeds), Quote Rooms (/q/), or Meeting Schedulers (/book/).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['mint', 'list', 'revoke'], description: 'Default: mint' },
        portal_id: { type: 'string', format: 'uuid', description: 'Required when action=revoke' },
        ...(zodToJsonSchema(createPortalTokenRequestSchema).properties as Record<string, unknown>),
      },
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'mint' },
            ...(zodToJsonSchema(createPortalTokenRequestSchema).properties as Record<string, unknown>),
          },
          required: ['kind'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'list' },
            kind: { type: 'string', enum: ['quote_room', 'lead_form', 'booking_link'] },
          },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'revoke' },
            portal_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'portal_id'],
        },
      ],
    },
  },

  {
    name: 'crm_classify_reply_intent',
    description: 'Classify an inbound buyer reply into intent (ready_to_sign, pricing_objection, procurement_handoff, timeline_delay, unsubscribe_optout, general_question), immediately enforce opt-out compliance, or queue a governed Decision Card proposal onto /today.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(classifyReplyRequestSchema),
  },
  {
    name: 'crm_add_deal_memory',
    description: 'Persist an institutional account or deal memory (objection, concession, competitor, commitment, stakeholder preference, or enrichment) for future briefs and search.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(createAccountMemorySchema),
  },
  {
    name: 'crm_enrich_record',
    description: 'Run waterfall domain + AI firmographic enrichment on a Company or Person, updating missing fields and logging an enrichment memory.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(enrichRecordRequestSchema, {
      extraProperties: {
        object_slug: { type: 'string', enum: ['company', 'person'] },
        record_id: { type: 'string', format: 'uuid' },
      },
      extraRequired: ['object_slug', 'record_id'],
    }),
  },
  {
    name: 'crm_list_notifications',
    description: 'List rep notifications (@mentions, buyer Deal Room Q&A, quote signatures, transcript review cards) with unread_count.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        unread_only: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'crm_manage_sequence_templates',
    description: 'List, create/update, or delete reusable multi-step sequence templates (1 to 10 steps with {{first_name}} and {{company_name}} variables) and live reply-rate metrics.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'upsert', 'delete'] },
        slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' },
        name: { type: 'string', minLength: 1, maxLength: 160 },
        description: { type: 'string', maxLength: 1000 },
        status: { type: 'string', enum: ['active', 'paused', 'archived'] },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              delay_days: { type: 'integer', minimum: 0, maximum: 90 },
              subject: { type: 'string', minLength: 1, maxLength: 200 },
              body_template: { type: 'string', minLength: 1, maxLength: 8000 },
              subject_b: { type: 'string', maxLength: 200 },
              body_template_b: { type: 'string', maxLength: 8000 },
            },
            required: ['delay_days', 'subject', 'body_template'],
          },
        },
        stop_on_reply: { type: 'boolean' },
        stop_on_deal_close: { type: 'boolean' },
        ab_enabled: { type: 'boolean' },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: { action: { type: 'string', const: 'list' } },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'delete' },
            slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' },
          },
          required: ['action', 'slug'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'upsert' },
            slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' },
            name: { type: 'string', minLength: 1, maxLength: 160 },
            description: { type: 'string', maxLength: 1000 },
            status: { type: 'string', enum: ['active', 'paused', 'archived'] },
            steps: {
              type: 'array',
              minItems: 1,
              maxItems: 10,
              items: {
                type: 'object',
                properties: {
                  delay_days: { type: 'integer', minimum: 0, maximum: 90 },
                  subject: { type: 'string', minLength: 1, maxLength: 200 },
                  body_template: { type: 'string', minLength: 1, maxLength: 8000 },
                  subject_b: { type: 'string', maxLength: 200 },
                  body_template_b: { type: 'string', maxLength: 8000 },
                },
                required: ['delay_days', 'subject', 'body_template'],
              },
            },
            stop_on_reply: { type: 'boolean' },
            stop_on_deal_close: { type: 'boolean' },
            ab_enabled: { type: 'boolean' },
          },
          required: ['action', 'slug', 'name', 'steps'],
        },
      ],
    },
  },
  {
    name: 'crm_get_transcript_webhook_config',
    description: 'Fetch per-org direct public HMAC call transcript webhook URLs across Granola, Fireflies, Zoom, Google Meet, and Recall.ai (raw HMAC secrets are redacted for non-admin agents).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'crm_manage_cadence_run',
    description: 'Pause, resume, or cancel an enrolled rep cadence run with strict state-machine enforcement.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        cadence_run_id: { type: 'string', format: 'uuid' },
        action: { type: 'string', enum: ['pause', 'resume', 'cancel'] },
        reason: { type: 'string' },
      },
      required: ['cadence_run_id', 'action'],
    },
  },
  {
    name: 'crm_get_worker_status',
    description: 'Inspect the latest durable worker heartbeat (last tick timestamp, shadow mode, cadences sent, mailboxes polled, webhooks delivered, rotting deals escalated, snoozed threads reopened, auto-capture suggestions discovered) and registered workflow specs.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'crm_ask_revenue_agent',
    description: 'Ask a grounded natural-language question across live CRM deals, contacts, companies, quotes, inbox threads, tasks, cadences, and forecast. Returns verified citations with canonical record links and structured proposed actions.',
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', minLength: 1 },
        route_context: { type: 'string' },
        record_object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
      },
      required: ['question'],
    },
  },
  {
    name: 'crm_list_capture_suggestions',
    description: 'List zero-entry auto-captured contact and company suggestions discovered from synced emails, calendar events, bookings, and call transcripts.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'accepted', 'dismissed', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'crm_scan_auto_capture',
    description: 'Scan recent synced email, calendar, booking, and transcript activity to discover uncaptured external contacts and companies without polluting existing records.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        lookback_days: { type: 'integer', minimum: 1, maximum: 365 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'crm_resolve_capture_suggestion',
    description: 'Accept (creating or enriching the linked company and contact atomically) or dismiss a pending auto-capture suggestion, or batch-accept high-confidence suggestions.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['accept', 'dismiss', 'accept_batch'] },
        suggestion_id: { type: 'string', format: 'uuid' },
        ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
        min_confidence: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'accept' },
            suggestion_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'suggestion_id'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'dismiss' },
            suggestion_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'suggestion_id'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'accept_batch' },
            ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
            min_confidence: { type: 'number', minimum: 0, maximum: 1 },
          },
          required: ['action'],
        },
      ],
    },
  },
  {
    name: 'crm_update_inbox_thread_state',
    description: 'Assign, snooze, close, reopen, tag, or reprioritize a shared CRM inbox thread.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        thread_key: { type: 'string', minLength: 1 },
        status: { type: 'string', enum: ['open', 'snoozed', 'closed'] },
        assignee_actor_id: { type: ['string', 'null'] },
        priority: { type: 'string', enum: ['normal', 'high', 'urgent'] },
        snoozed_until: { type: ['string', 'null'], format: 'date-time' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['thread_key'],
    },
  },
  {
    name: 'crm_add_inbox_thread_note',
    description: 'Add a private internal team note with optional @mentions to a shared CRM inbox thread (never sent to external buyers).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        thread_key: { type: 'string', minLength: 1 },
        body_text: { type: 'string', minLength: 1 },
        author_name: { type: 'string' },
      },
      required: ['thread_key', 'body_text'],
    },
  },
  {
    name: 'crm_draft_inbox_copilot_reply',
    description: 'Generate a grounded buyer reply draft for a shared inbox thread using thread messages, private team notes (never leaked verbatim), and linked CRM deal context.',
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        thread_key: { type: 'string', minLength: 1 },
        tone: { type: 'string', enum: ['concise', 'warm', 'executive', 'objection_handle'] },
        instruction: { type: 'string' },
      },
      required: ['thread_key'],
    },
  },
  {
    name: 'crm_list_filesystem',
    description: 'List Knowledge and Skills Markdown files across workspace, user, and built-in system scopes (or search paired archway-kb via archway.kb.v1).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', enum: ['knowledge', 'skills'] },
        scope: { type: 'string', enum: ['workspace', 'user', 'system'] },
        query: { type: 'string' },
      },
    },
  },
  {
    name: 'crm_read_filesystem',
    description: 'Read a Knowledge or Skills Markdown file by virtual path (e.g. skills/system/meddicc-qualification.md or knowledge/workspace/icp.md).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', minLength: 1 } },
      required: ['path'],
    },
  },
  {
    name: 'crm_put_filesystem',
    description: 'Create or update a Knowledge or Skills file in standalone mode, or submit a kb_propose_update draft when paired with archway-kb.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1 },
        title: { type: 'string' },
        tldr: { type: 'string' },
        content_markdown: { type: 'string', minLength: 1 },
        decline_code: { type: 'string' },
      },
      required: ['path', 'content_markdown'],
    },
  },
  {
    name: 'crm_manage_user_memory',
    description: 'List, add, or forget private per-user cross-chat agent preferences and corrections isolated to the calling actor.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'delete'] },
        kind: { type: 'string', enum: ['preference', 'follow_up', 'correction', 'context'] },
        content: { type: 'string', minLength: 1 },
        memory_id: { type: 'string', format: 'uuid' },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: { action: { type: 'string', const: 'list' } },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'add' },
            kind: { type: 'string', enum: ['preference', 'follow_up', 'correction', 'context'] },
            content: { type: 'string', minLength: 1 },
          },
          required: ['action', 'content'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'delete' },
            memory_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'memory_id'],
        },
      ],
    },
  },
  {
    name: 'crm_get_workspace_policy',
    description: 'Inspect the three-channel workspace governance policy matrix (in_app, agents, api) and personal agent autonomy settings.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_restore_deleted_record',
    description: 'List soft-deleted CRM records in Deleted Items or restore an archived record back to active state under deletion policy checks.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'restore'] },
        object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'list' },
            object_slug: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'restore' },
            object_slug: { type: 'string' },
            record_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'object_slug', 'record_id'],
        },
      ],
    },
  },
  {
    name: 'crm_manage_capture_policy',
    description: 'Inspect or update mailbox auto-capture mode (off, on_reply, on_outbound, always) and exclusion categories, or list and restore quarantined activities.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get_policy', 'list_exclusions', 'restore_exclusion'] },
        mailbox_key: { type: 'string' },
        exclusion_id: { type: 'string', format: 'uuid' },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'get_policy' },
            mailbox_key: { type: 'string' },
          },
          required: ['action'],
        },
        {
          type: 'object',
          properties: { action: { type: 'string', const: 'list_exclusions' } },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'restore_exclusion' },
            exclusion_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'exclusion_id'],
        },
      ],
    },
  },
  {
    name: 'crm_invoke_mcp_connector',
    description: 'List registered outbound MCP client connectors, discover tools on an external or Estate MCP endpoint, or invoke a connector tool under SSRF and Action Ledger guards.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'discover', 'invoke'] },
        connector_slug: { type: 'string' },
        tool_name: { type: 'string' },
        arguments: { type: 'object' },
        warrant_token: { type: 'string' },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: { action: { type: 'string', const: 'list' } },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'discover' },
            connector_slug: { type: 'string', minLength: 1 },
          },
          required: ['action', 'connector_slug'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'invoke' },
            connector_slug: { type: 'string', minLength: 1 },
            tool_name: { type: 'string', minLength: 1 },
            arguments: { type: 'object' },
            warrant_token: { type: 'string' },
          },
          required: ['action', 'connector_slug', 'tool_name'],
        },
      ],
    },
  },
  {
    name: 'crm_manage_rules_and_formulas',
    description: 'List cross-record validation rules and computed formula fields, or evaluate them against a live CRM record.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'evaluate'] },
        object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
      },
      required: ['action'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'list' },
            object_slug: { type: 'string' },
          },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'evaluate' },
            object_slug: { type: 'string' },
            record_id: { type: 'string', format: 'uuid' },
          },
          required: ['action', 'object_slug', 'record_id'],
        },
      ],
    },
  },
  {
    name: 'crm_generate_meeting_prep',
    description: 'Generate an autonomous CRM-first Meeting Prep brief combining attendee warmth, deal risks, active Knowledge/Skills context, and prior rep corrections.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
        booking_id: { type: 'string', format: 'uuid' },
        title: { type: 'string' },
      },
      required: ['object_slug', 'record_id'],
    },
  },

  // =========================================================================
  // HIGH-RISK / DESTRUCTIVE ACTION-LEDGER-GOVERNED TOOLS (3)
  // =========================================================================
  {
    name: 'crm_issue_quote',
    description: 'Issue a versioned B2B quote via Lane 2 transactional mail. High-risk external side effect gated by Archway Action Ledger.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        quote_id: { type: 'string', format: 'uuid' },
        recipient_email: { type: 'string', format: 'email' },
        warrant_token: { type: 'string' },
      },
      required: ['quote_id', 'recipient_email'],
    },
  },
  {
    name: 'crm_advance_deal_stage',
    description: 'Advance a deal to a target pipeline stage while enforcing Stage-Gate Blueprints (422) and Action Ledger approval warrants (403) on approval-gated stages.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        deal_id: { type: 'string', format: 'uuid' },
        stage_slug: { type: 'string' },
        patch: { type: 'object' },
        warrant_token: { type: 'string' },
      },
      required: ['deal_id', 'stage_slug'],
    },
  },
  {
    name: 'crm_propose_merge',
    description: 'Merge a duplicate loser record into a winner record (re-pointing links, activities, and recording X-Merged-Into tombstone). Destructive action strictly gated by Archway Action Ledger.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        winner_id: { type: 'string', format: 'uuid' },
        loser_id: { type: 'string', format: 'uuid' },
        reason: { type: 'string' },
        warrant_token: { type: 'string' },
      },
      required: ['object', 'winner_id', 'loser_id'],
    },
  },
  ...CRM_V24_MCP_TOOLS,
  ...CRM_V25_PIPELINE_MCP_TOOLS,
];

const MCP_TOOL_BY_NAME = new Map<string, McpToolDefinition>(CRM_MCP_TOOLS.map((t) => [t.name, t]));

export function isMcpToolReadOnly(name: string): boolean {
  return MCP_TOOL_BY_NAME.get(name)?.annotations.readOnlyHint === true;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export const CRM_MCP_RESOURCES: McpResourceDefinition[] = [
  {
    uri: 'crm://today',
    name: 'Today Action Briefing',
    description: 'Live calm Today briefing with open pipeline totals, pending quote decisions, rotting deals, and open tasks.',
    mimeType: 'application/json',
  },
  {
    uri: 'crm://pipeline/default',
    name: 'Default Pipeline Board',
    description: 'Active B2B pipeline board with Stage-Gate Blueprints, rotting SLAs, and integer-cents raw/weighted totals.',
    mimeType: 'application/json',
  },
  {
    uri: 'crm://forecast/current',
    name: 'Current Quarter Forecast',
    description: 'Quarterly Commit / Best Case / Pipeline / Closed Won forecast rollup with rep quota attainment.',
    mimeType: 'application/json',
  },
  {
    uri: 'crm://agents/status',
    name: 'Agent Principals & Autonomy Status',
    description: 'Active scoped agent principals, autonomy ladder rungs, acceptance rates, and kill-switch state.',
    mimeType: 'application/json',
  },
  {
    uri: 'crm://agents/runs',
    name: 'Shared Cross-Bot Runs & Handoffs',
    description: 'Recent multi-agent execution traces and handoffs across Grok Bot, Hermes, OpenClaw, Eve, and Estate agents.',
    mimeType: 'application/json',
  },
  {
    uri: 'crm://openapi',
    name: 'Archway CRM OpenAPI 3.1 Spec',
    description: 'Machine-readable OpenAPI 3.1.0 specification for all Archway CRM REST and MCP routes.',
    mimeType: 'application/json',
  },
];

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments?: Array<{ name: string; description: string; required?: boolean }>;
}

export const CRM_MCP_PROMPTS: McpPromptDefinition[] = [
  {
    name: 'triage_rotting_deals',
    description: 'Audit rotting deals across the active pipeline, inspect Stage-Gate Blueprint gaps, and propose safe next actions.',
    arguments: [{ name: 'pipeline_slug', description: 'Optional pipeline slug (defaults to org default)', required: false }],
  },
  {
    name: 'prepare_call_brief',
    description: 'Assemble a pre-meeting executive brief combining CRM 360, institutional deal memories, and Estate signals.',
    arguments: [
      { name: 'object', description: 'Object slug (deal, company, or person)', required: true },
      { name: 'id', description: 'Record UUID', required: true },
    ],
  },
  {
    name: 'draft_quote_revision',
    description: 'Simulate forecast impact and draft a governed B2B quote revision grounded in institutional concession memories.',
    arguments: [
      { name: 'deal_id', description: 'Target deal UUID', required: true },
      { name: 'discount_note', description: 'Buyer objection or discount context', required: false },
    ],
  },
  {
    name: 'quarterly_forecast_review',
    description: 'Review quarterly Commit vs Quota attainment, flag Stage-Gate risks, and highlight multi-touch attribution winners.',
    arguments: [{ name: 'quarter', description: 'Fiscal quarter such as 2026-Q4', required: false }],
  },
];

export interface CrmMcpRuntime extends CrmMcpV24Runtime, V25PipelineToolRuntime {
  repo: CrmRepository;
  phase2?: CrmPhase2Repository;
  mail: TransactionalMailTransport;
  mailFrom: string;
  replyToDomain: string;
  replySigningSecret: string;
  portalSigningSecret?: string;
  portalsBaseUrl?: string;
  publicBaseUrl?: string;
  ensureQuoteRoomLinks?: (
    ctx: ActorContext,
    quote: Record<string, unknown>,
  ) => Promise<{ buyerRoomUrl: string; pdfUrl: string; token: string; reused: boolean }>;
  ledger?: ActionLedgerPort;
  assembleBrief?: (ctx: ActorContext, objectSlug: string, recordId: string) => Promise<unknown>;
  hybridSearch?: (
    ctx: ActorContext,
    input: { query: string; objectSlugs?: HybridSearchObjectSlug[]; limit?: number },
  ) => Promise<unknown>;
  simulateAction?: (ctx: ActorContext, input: SimulationInput) => Promise<unknown>;
  classifyReplyIntent?: (
    ctx: ActorContext,
    input: {
      fromEmail: string;
      subject: string;
      bodyText: string;
      dealId?: string;
      personId?: string;
      threadId?: string;
      externalMessageId?: string;
    },
  ) => Promise<unknown>;
  getForecast?: (ctx: ActorContext, opts?: { quarter?: string; currency?: string }) => Promise<unknown>;
  listMemories?: (
    ctx: ActorContext,
    opts?: { objectSlug?: string; recordId?: string; category?: string },
  ) => Promise<unknown>;
  addMemory?: (
    ctx: ActorContext,
    input: {
      object_slug: string;
      record_id: string;
      category: 'objection' | 'concession' | 'competitor' | 'commitment' | 'stakeholder_preference' | 'enrichment';
      summary: string;
      details: Record<string, unknown>;
      confidence_bps: number;
    },
  ) => Promise<unknown>;
  enrichRecord?: (
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    input: { domain?: string; email?: string; apply_fields: boolean; overwrite?: boolean },
  ) => Promise<unknown>;
  listAgentPrincipals?: (ctx: ActorContext) => Promise<unknown>;
  priceQuotePreview?: (
    ctx: ActorContext,
    input: {
      price_book_slug?: string;
      target_currency?: string;
      items: Array<{ sku: string; quantity: number; extra_discount_bps?: number }>;
    },
  ) => Promise<unknown>;
  listPlaybooks?: (ctx: ActorContext, limit?: number) => Promise<unknown>;
  queueProposal?: (
    ctx: ActorContext,
    input: {
      kind:
        | 'reply_response'
        | 'quote_revision'
        | 'stage_move'
        | 'buying_committee_add'
        | 'opt_out_compliance'
        | 'portal_link_send'
        | 'cadence_send';
      intent: string;
      confidenceBps: number;
      risk: 'low' | 'standard' | 'high';
      objectSlug: string;
      recordId: string;
      dealId?: string;
      personId?: string;
      headline: string;
      rationale: string;
      draftReplySubject?: string;
      draftReplyText?: string;
      payload: Record<string, unknown>;
    },
  ) => Promise<Record<string, unknown>>;
  claimLease?: (
    ctx: ActorContext,
    input: { object_slug: string; record_id: string; purpose: string; ttl_seconds?: number; holder_agent_slug?: string },
  ) => Promise<unknown>;
  releaseLease?: (
    ctx: ActorContext,
    input: { object_slug: string; record_id: string; lease_token?: string },
  ) => Promise<{ released: boolean; object_slug: string; record_id: string }>;
  logAgentRun?: (
    ctx: ActorContext,
    input: {
      run_kind: 'tool_call' | 'workflow' | 'handoff' | 'proposal' | 'eval';
      status?: 'running' | 'completed' | 'handoff' | 'blocked' | 'failed';
      object_slug?: string | null;
      record_id?: string | null;
      handoff_to_agent?: string | null;
      summary: string;
      input?: Record<string, unknown>;
      output?: Record<string, unknown>;
      duration_ms?: number | null;
    },
  ) => Promise<{ id?: string }>;
  listAgentRuns?: (
    ctx: ActorContext,
    opts?: { agentSlug?: string; handoffToAgent?: string; objectSlug?: string; recordId?: string; limit?: number },
  ) => Promise<unknown>;
  enrollCadence?: (
    ctx: ActorContext,
    input: ReturnType<(typeof enrollCadenceRequestSchema)['parse']> & {
      origin_actor_type?: 'human' | 'agent' | 'system';
    },
  ) => Promise<unknown>;
  listDealDocuments?: (ctx: ActorContext, objectSlug: string, recordId: string) => Promise<unknown>;
  createDealDocument?: (
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    input: {
      title: string;
      doc_kind: 'w9' | 'msa' | 'soc2' | 'proposal_pdf' | 'order_form' | 'other';
      storage_ref: string;
      content_type: string;
      byte_size: number;
      share_with_buyer_portal: boolean;
    },
  ) => Promise<unknown>;
  getCatalogAndCalendars?: (ctx: ActorContext) => Promise<unknown>;
  getIntegrationsStatus?: (ctx: ActorContext) => Promise<unknown>;
  syncMailbox?: (ctx: ActorContext, mailboxId: string) => Promise<unknown>;
  listViews?: (ctx: ActorContext, objectSlug?: string) => Promise<unknown>;
  scanDuplicates?: (
    ctx: ActorContext,
    objectSlug: string,
    opts?: { minScoreBps?: number; limit?: number },
  ) => Promise<unknown>;
  listInboxThreads?: (ctx: ActorContext, opts?: { limit?: number }) => Promise<Array<{ latest_direction?: string }>>;
  listEmailTemplates?: (ctx: ActorContext, category?: string) => Promise<Array<Record<string, unknown>>>;
  upsertEmailTemplate?: (
    ctx: ActorContext,
    input: {
      slug: string;
      name: string;
      category: string;
      subject_template: string;
      body_template: string;
      variables: string[];
    },
  ) => Promise<Record<string, unknown>>;
  deleteEmailTemplate?: (ctx: ActorContext, slug: string) => Promise<{ slug: string; deleted: boolean }>;
  getRevenueReport?: (
    ctx: ActorContext,
    opts?: { quarter?: string; currency?: string },
  ) => Promise<Record<string, unknown>>;
  runCustomAnalytics?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  listRbacPolicies?: (ctx: ActorContext) => Promise<unknown>;
  listPlaybookRulesAndWidgets?: (ctx: ActorContext) => Promise<unknown>;
  getEstateSignals?: (ctx: ActorContext, objectSlug: string, recordId: string) => Promise<unknown>;
  manageDealRoom?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  runDealDeskAutopilot?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  ingestProviderTranscript?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  listNotifications?: (ctx: ActorContext, opts?: { unreadOnly?: boolean; limit?: number }) => Promise<unknown>;
  manageSequenceTemplates?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  getTranscriptWebhookConfig?: (ctx: ActorContext) => Promise<unknown>;
  manageCadenceRun?: (
    ctx: ActorContext,
    input: { cadence_run_id: string; action: 'pause' | 'resume' | 'cancel'; reason?: string },
  ) => Promise<unknown>;
  getWorkerStatus?: (ctx: ActorContext) => Promise<unknown>;
  askRevenueAgent?: (
    ctx: ActorContext,
    input: { question: string; route_context?: string; record_object_slug?: string; record_id?: string },
  ) => Promise<unknown>;
  listCaptureSuggestions?: (
    ctx: ActorContext,
    opts?: { status?: 'pending' | 'accepted' | 'dismissed' | 'all'; limit?: number },
  ) => Promise<unknown>;
  scanAutoCapture?: (
    ctx: ActorContext,
    opts?: { lookback_days?: number; limit?: number },
  ) => Promise<unknown>;
  resolveCaptureSuggestion?: (
    ctx: ActorContext,
    input: { action: 'accept' | 'dismiss' | 'accept_batch'; suggestion_id?: string; ids?: string[]; min_confidence?: number },
  ) => Promise<unknown>;
  updateInboxThreadState?: (
    ctx: ActorContext,
    threadKey: string,
    input: { status?: 'open' | 'snoozed' | 'closed'; assignee_actor_id?: string | null; priority?: 'normal' | 'high' | 'urgent'; snoozed_until?: string | null; tags?: string[] },
  ) => Promise<unknown>;
  addInboxThreadNote?: (
    ctx: ActorContext,
    threadKey: string,
    input: { body_text: string; author_name?: string },
  ) => Promise<unknown>;
  draftInboxCopilotReply?: (
    ctx: ActorContext,
    threadKey: string,
    input: { tone?: 'concise' | 'warm' | 'executive' | 'objection_handle'; instruction?: string },
  ) => Promise<unknown>;
  listFilesystem?: (ctx: ActorContext, opts?: { root?: string; scope?: string; query?: string }) => Promise<unknown>;
  readFilesystem?: (ctx: ActorContext, path: string) => Promise<unknown>;
  putFilesystem?: (
    ctx: ActorContext,
    input: { path: string; title?: string; tldr?: string; content_markdown: string; decline_code?: string },
  ) => Promise<unknown>;
  manageUserMemory?: (
    ctx: ActorContext,
    input: { action: 'list' | 'add' | 'delete'; kind?: string; content?: string; memory_id?: string },
  ) => Promise<unknown>;
  getWorkspacePolicy?: (ctx: ActorContext) => Promise<unknown>;
  restoreDeletedRecord?: (
    ctx: ActorContext,
    input: { action: 'list' | 'restore'; object_slug?: string; record_id?: string; limit?: number },
  ) => Promise<unknown>;
  manageCapturePolicy?: (
    ctx: ActorContext,
    input: { action: 'get_policy' | 'list_exclusions' | 'restore_exclusion'; mailbox_key?: string; exclusion_id?: string },
  ) => Promise<unknown>;
  invokeMcpConnector?: (
    ctx: ActorContext,
    input: { action: 'list' | 'discover' | 'invoke'; connector_slug?: string; tool_name?: string; arguments?: Record<string, unknown>; warrant_token?: string },
  ) => Promise<unknown>;
  manageRulesAndFormulas?: (
    ctx: ActorContext,
    input: { action: 'list' | 'evaluate'; object_slug?: string; record_id?: string },
  ) => Promise<unknown>;
  generateMeetingPrep?: (
    ctx: ActorContext,
    input: { object_slug: string; record_id: string; booking_id?: string; title?: string },
  ) => Promise<unknown>;
  getOpenApiSpec?: () => Record<string, unknown>;
  onEvent?: (orgId: string, eventName: string, properties: Record<string, unknown>) => Promise<unknown>;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function assertAgentToolPolicy(ctx: ActorContext, toolName: string): void {
  const principal = ctx.agentPrincipal;
  if (!principal) return;

  if (!principal.allowedTools.includes(toolName)) {
    throw new CrmDomainError(
      403,
      'TOOL_NOT_ALLOWED',
      `Agent principal '${principal.slug}' is not permitted to invoke tool '${toolName}'`,
    );
  }

  const SHADOW_MODE_SAFE_TOOLS = new Set([
    'crm_queue_proposal',
    'crm_claim_record',
    'crm_release_record',
    'crm_log_handoff',
  ]);
  const toolDef = MCP_TOOL_BY_NAME.get(toolName);
  if (
    principal.autonomyRung === 'shadow_mode' &&
    toolDef &&
    !toolDef.annotations.readOnlyHint &&
    !SHADOW_MODE_SAFE_TOOLS.has(toolName)
  ) {
    throw new CrmDomainError(
      403,
      'SHADOW_MODE_ONLY',
      `Agent principal '${principal.slug}' is in shadow_mode and cannot execute mutating tool '${toolName}'. Invoke crm_simulate_action, crm_queue_proposal, or crm_log_handoff instead, or graduate autonomy_rung.`,
    );
  }
}

export async function handleCrmMcpRequest(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  rpc: JsonRpcRequest,
): Promise<Record<string, unknown> | null> {
  const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
  const id = hasId ? (rpc.id ?? null) : null;
  const result = await dispatchCrmMcpRequest(runtime, ctx, rpc, id);
  return hasId ? result : null;
}

async function dispatchCrmMcpRequest(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  rpc: JsonRpcRequest,
  id: string | number | null,
): Promise<Record<string, unknown>> {
  if (rpc.method === 'ping') {
    return {
      jsonrpc: '2.0',
      id,
      result: {},
    };
  }

  if (typeof rpc.method === 'string' && rpc.method.startsWith('notifications/')) {
    return {
      jsonrpc: '2.0',
      id,
      result: {},
    };
  }

  if (rpc.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'archway-crm', version: '2.7.0' },
        capabilities: { tools: {}, resources: {}, prompts: {} },
      },
    };
  }

  if (rpc.method === 'tools/list') {
    const allowed = ctx.agentPrincipal?.allowedTools;
    const tools = allowed ? CRM_MCP_TOOLS.filter((t) => allowed.includes(t.name)) : CRM_MCP_TOOLS;
    return {
      jsonrpc: '2.0',
      id,
      result: { tools },
    };
  }

  if (rpc.method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { resources: CRM_MCP_RESOURCES },
    };
  }

  if (rpc.method === 'resources/read') {
    const uri = String(rpc.params?.uri ?? '');
    try {
      let data: unknown;
      if (uri === 'crm://today') {
        assertAgentToolPolicy(ctx, 'crm_get_today_briefing');
        data = await runtime.repo.getTodayBriefing(ctx);
      } else if (uri === 'crm://pipeline/default') {
        assertAgentToolPolicy(ctx, 'crm_get_pipeline_board');
        data = await runtime.repo.getPipelineBoard(ctx);
      } else if (uri === 'crm://forecast/current') {
        assertAgentToolPolicy(ctx, 'crm_get_forecast');
        data = runtime.getForecast
          ? await runtime.getForecast(ctx)
          : { note: 'Forecast repository not attached' };
      } else if (uri === 'crm://agents/status') {
        if (ctx.agentPrincipal) {
          throw new CrmDomainError(403, 'TOOL_NOT_ALLOWED', 'Agent principals cannot inspect org agent status');
        }
        data = runtime.listAgentPrincipals
          ? await runtime.listAgentPrincipals(ctx)
          : { principals: [] };
      } else if (uri === 'crm://agents/runs') {
        assertAgentToolPolicy(ctx, 'crm_list_agent_runs');
        data = runtime.listAgentRuns
          ? await runtime.listAgentRuns(ctx, { limit: 40 })
          : [];
      } else if (uri === 'crm://openapi') {
        data = runtime.getOpenApiSpec ? runtime.getOpenApiSpec() : { openapi: '3.1.0', info: { title: 'Archway CRM API' } };
      } else {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(data),
            },
          ],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (rpc.method === 'prompts/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { prompts: CRM_MCP_PROMPTS },
    };
  }

  if (rpc.method === 'prompts/get') {
    const promptName = String(rpc.params?.name ?? '');
    const pArgs = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
    const promptDef = CRM_MCP_PROMPTS.find((p) => p.name === promptName);
    if (!promptDef) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown prompt: ${promptName}` },
      };
    }
    let text = '';
    if (promptName === 'triage_rotting_deals') {
      const slug = pArgs.pipeline_slug ? String(pArgs.pipeline_slug) : 'default';
      text = `1. Call crm_get_pipeline_board (pipeline_slug=${slug}) and crm_get_today_briefing.\n2. Identify deals exceeding their stage rotting SLA.\n3. For each rotting deal, inspect crm_list_deal_memories and simulate next stage readiness via crm_simulate_action before proposing tasks or follow-up emails.`;
    } else if (promptName === 'prepare_call_brief') {
      text = `1. Call crm_get_meeting_brief and crm_list_deal_memories for ${String(pArgs.object ?? 'deal')} ${String(pArgs.id ?? '<id>')}.\n2. Summarize open buyer objections, recent concessions, buying committee champions/blockers, and top 3 call talking points.`;
    } else if (promptName === 'draft_quote_revision') {
      text = `1. Call crm_get_360_context and crm_list_deal_memories for deal ${String(pArgs.deal_id ?? '<deal_id>')}.\n2. Context note: ${String(pArgs.discount_note ?? 'Review prior quote terms')}.\n3. Draft a revised quote with crm_create_quote (surfaces as a governed Decision Card on /today) and never send externally without an Action Ledger warrant.`;
    } else if (promptName === 'quarterly_forecast_review') {
      text = `1. Call crm_get_forecast (quarter=${String(pArgs.quarter ?? 'current')}) and crm_get_pipeline_board.\n2. Compare Commit + Closed Won against rep quotas, flag Commit deals missing Stage-Gate requirements via crm_simulate_action, and summarize gap-to-quota actions.`;
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        description: promptDef.description,
        messages: [{ role: 'user', content: { type: 'text', text } }],
      },
    };
  }

  if (rpc.method === 'tools/call') {
    const params = rpc.params ?? {};
    const name = String(params.name ?? '');
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const agentCtx: ActorContext = {
      ...ctx,
      actorKind: 'agent',
      sourceKind: 'agent',
    };

    try {
      assertAgentToolPolicy(agentCtx, name);
      const value = await dispatchTool(runtime, agentCtx, name, args);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: value,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code =
        err instanceof RbacDeniedError
          ? err.code
          : err instanceof CrmDomainError
            ? err.code
            : 'TOOL_ERROR';
      const details =
        err instanceof RbacDeniedError
          ? err.fields.length > 0
            ? { fields: err.fields }
            : undefined
          : err instanceof CrmDomainError
            ? err.details
            : undefined;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ code, message, ...(details ? { details } : {}) }) }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${rpc.method}` },
  };
}

async function emitMcpEvent(
  runtime: CrmMcpRuntime,
  orgId: string,
  eventName: string,
  properties: Record<string, unknown>,
) {
  if (runtime.onEvent) {
    await runtime.onEvent(orgId, eventName, { ...properties, source_channel: 'mcp' }).catch(() => {});
  }
}

async function dispatchTool(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const toolDef = MCP_TOOL_BY_NAME.get(name);
  if (!toolDef) {
    throw new CrmDomainError(404, 'UNKNOWN_TOOL', `Unknown MCP tool '${name}'`);
  }
  if (ctx.role === 'read_only' && toolDef.annotations.readOnlyHint !== true) {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot invoke mutating tool '${name}'`);
  }

  // === READ-ONLY TOOLS ===
  if (name === 'crm_query_records') {
    const slug = String(args.object);
    let cursor: CursorSpec | null = null;
    if (args.cursor !== undefined && args.cursor !== null) {
      if (typeof args.cursor !== 'object' || Array.isArray(args.cursor)) {
        throw new CrmDomainError(422, 'INVALID_CURSOR', 'cursor must be an object with sort_value and record_id');
      }
      const rawCursor = args.cursor as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(rawCursor, 'sort_value') || typeof rawCursor.record_id !== 'string' || !rawCursor.record_id.trim()) {
        throw new CrmDomainError(422, 'INVALID_CURSOR', 'cursor must include sort_value and non-empty string record_id');
      }
      cursor = {
        sort_value: rawCursor.sort_value,
        record_id: rawCursor.record_id,
      };
    }
    const out = await runtime.repo.queryRecords(ctx, slug, {
      filter: (args.filter as FilterNode | undefined) ?? null,
      sort: (args.sort as SortSpec | undefined) ?? null,
      cursor,
      limit: args.limit !== undefined ? Number(args.limit) : 50,
    });
    const requested = Array.isArray(args.fields)
      ? (args.fields as unknown[]).filter((f): f is string => typeof f === 'string' && f.length > 0)
      : null;
    if (requested && requested.length > 0) {
      const keep = new Set(['id', ...requested]);
      return {
        ...out,
        rows: out.rows.map((r) => {
          const obj: Record<string, unknown> = {};
          for (const k of keep) if (k in r) obj[k] = r[k];
          return obj;
        }),
      };
    }
    if (args.compact === true) {
      const keepBySlug: Record<string, string[]> = {
        deal: ['id', 'title', 'pipeline_slug', 'stage_slug', 'status', 'amount_cents', 'currency', 'close_date', 'company_id', 'owner_id'],
        company: ['id', 'name', 'domain_norm', 'industry', 'arr_cents', 'currency', 'lifecycle_stage', 'owner_id'],
        person: ['id', 'first_name', 'last_name', 'primary_email_norm', 'title', 'company_id', 'relationship_score', 'consent_state'],
      };
      const keys = keepBySlug[slug];
      if (keys) {
        return {
          ...out,
          rows: out.rows.map((r) => {
            const obj: Record<string, unknown> = {};
            for (const k of keys) if (k in r) obj[k] = r[k];
            return obj;
          }),
        };
      }
    }
    return out;
  }

  if (name === 'crm_price_quote_preview') {
    if (!runtime.priceQuotePreview) {
      throw new CrmDomainError(501, 'CPQ_NOT_CONFIGURED', 'CPQ quote pricing preview is not enabled on this server');
    }
    const parsed = priceQuotePreviewSchema.parse(args);
    const pricing = await runtime.priceQuotePreview(ctx, parsed);
    return { pricing };
  }

  if (name === 'crm_list_playbooks') {
    if (!runtime.listPlaybooks) {
      throw new CrmDomainError(501, 'PLAYBOOKS_NOT_CONFIGURED', 'Playbooks listing is not enabled on this server');
    }
    const limit = args.limit ? Math.min(Math.max(Number(args.limit), 1), 100) : 25;
    return runtime.listPlaybooks(ctx, limit);
  }

  if (name === 'crm_list_agent_runs') {
    if (!runtime.listAgentRuns) {
      throw new CrmDomainError(501, 'COORDINATION_NOT_CONFIGURED', 'Agent runs log is not enabled on this server');
    }
    const runs = await runtime.listAgentRuns(ctx, {
      agentSlug: args.agent_slug ? String(args.agent_slug) : undefined,
      handoffToAgent: args.handoff_to_agent ? String(args.handoff_to_agent) : undefined,
      objectSlug: args.object_slug ? String(args.object_slug) : undefined,
      recordId: args.record_id ? String(args.record_id) : undefined,
      limit: args.limit ? Number(args.limit) : 40,
    });
    return { runs };
  }

  if (name === 'crm_list_catalog_and_calendars') {
    if (!runtime.getCatalogAndCalendars) {
      throw new CrmDomainError(501, 'CATALOG_NOT_CONFIGURED', 'Catalog and calendars lookup is not enabled on this server');
    }
    return runtime.getCatalogAndCalendars(ctx);
  }

  if (name === 'crm_list_integrations') {
    if (!runtime.getIntegrationsStatus) {
      throw new CrmDomainError(501, 'INTEGRATIONS_NOT_CONFIGURED', 'Integrations inspection is not enabled on this server');
    }
    return runtime.getIntegrationsStatus(ctx);
  }

  if (name === 'crm_get_record') {
    return runtime.repo.getRecord(ctx, String(args.object), String(args.id));
  }

  if (name === 'crm_get_record_history') {
    return runtime.repo.getRecordHistory(
      ctx,
      String(args.object),
      String(args.id),
      args.field ? String(args.field) : undefined,
    );
  }

  if (name === 'crm_score_dedupe') {
    const k = await initKernel();
    return k.scoreDedupe({
      a_name: String(args.a_name ?? ''),
      b_name: String(args.b_name ?? ''),
      a_domain: args.a_domain ? String(args.a_domain) : null,
      b_domain: args.b_domain ? String(args.b_domain) : null,
      a_email: args.a_email ? String(args.a_email) : null,
      b_email: args.b_email ? String(args.b_email) : null,
    });
  }

  if (name === 'crm_get_today_briefing') {
    return runtime.repo.getTodayBriefing(ctx);
  }

  if (name === 'crm_get_pipeline_board') {
    return runtime.repo.getPipelineBoard(
      ctx,
      args.pipeline_slug ? String(args.pipeline_slug) : undefined,
    );
  }

  if (name === 'crm_get_360_context') {
    return runtime.repo.getRecordContext(ctx, String(args.object), String(args.id));
  }

  if (name === 'crm_compile_nl_filter') {
    const slug = String(args.object ?? 'deal');
    const meta = await runtime.repo.getMetadata(ctx.orgId);
    const obj = meta.objects.find((o) => o.slug === slug);
    const customFields = Array.isArray(obj?.fields)
      ? (obj.fields as Array<{ slug: string; label: string; field_type: string }>)
      : [];
    return parseNaturalLanguageFilter(slug, String(args.query ?? ''), { customFields });
  }

  if (name === 'crm_get_meeting_brief') {
    const objectSlug = String(args.object ?? 'deal');
    const recordId = String(args.id ?? '');
    if (runtime.assembleBrief) {
      return runtime.assembleBrief(ctx, objectSlug, recordId);
    }
    const ctx360 = await runtime.repo.getRecordContext(ctx, objectSlug, recordId);
    return {
      object: objectSlug,
      record: ctx360.record,
      openTasksCount: ctx360.tasks.filter((t) => t.status === 'open').length,
      recentActivitiesCount: ctx360.activities.length,
      related: ctx360.related,
    };
  }

  if (name === 'crm_hybrid_search') {
    if (!runtime.hybridSearch) {
      throw new CrmDomainError(503, 'SEARCH_UNAVAILABLE', 'Hybrid search not attached to MCP runtime');
    }
    const parsed = hybridSearchRequestSchema.parse(args);
    return runtime.hybridSearch(ctx, {
      query: parsed.query,
      objectSlugs: parsed.object_slugs,
      limit: parsed.limit,
    });
  }

  if (name === 'crm_simulate_action') {
    if (!runtime.simulateAction) {
      throw new CrmDomainError(503, 'SIMULATOR_UNAVAILABLE', 'Agent simulation sandbox not attached to MCP runtime');
    }
    const parsed = simulateActionRequestSchema.parse(args);
    return runtime.simulateAction(ctx, parsed);
  }

  if (name === 'crm_get_forecast') {
    if (!runtime.getForecast) {
      throw new CrmDomainError(503, 'FORECAST_UNAVAILABLE', 'Forecast repository not attached to MCP runtime');
    }
    return runtime.getForecast(ctx, {
      quarter: args.quarter ? String(args.quarter) : undefined,
      currency: args.currency ? String(args.currency) : undefined,
    });
  }

  if (name === 'crm_list_deal_memories') {
    if (!runtime.listMemories) {
      throw new CrmDomainError(503, 'MEMORY_UNAVAILABLE', 'Institutional memory repository not attached to MCP runtime');
    }
    return runtime.listMemories(ctx, {
      objectSlug: args.object_slug ? String(args.object_slug) : undefined,
      recordId: args.record_id ? String(args.record_id) : undefined,
      category: args.category ? String(args.category) : undefined,
    });
  }

  // === LOW/STANDARD-RISK AUDITED WRITES ===
  if (name === 'crm_sync_mailbox') {
    if (!runtime.syncMailbox) {
      throw new CrmDomainError(501, 'MAILBOX_SYNC_NOT_CONFIGURED', 'Mailbox sync runtime is not enabled on this server');
    }
    const mailboxId = String(args.mailbox_id ?? '');
    if (!mailboxId) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'mailbox_id is required');
    }
    return runtime.syncMailbox(ctx, mailboxId);
  }

  if (name === 'crm_add_deal_memory') {
    if (!runtime.addMemory) {
      throw new CrmDomainError(503, 'MEMORY_UNAVAILABLE', 'Institutional memory repository not attached to MCP runtime');
    }
    const parsed = createAccountMemorySchema.parse(args);
    const memory = await runtime.addMemory(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_memory_recorded', {
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      category: parsed.category,
    });
    return { memory };
  }

  if (name === 'crm_enrich_record') {
    if (!runtime.enrichRecord) {
      throw new CrmDomainError(503, 'ENRICHMENT_UNAVAILABLE', 'Enrichment worker not attached to MCP runtime');
    }
    const objectSlug = String(args.object_slug ?? 'company');
    const recordId = String(args.record_id ?? '');
    const parsed = enrichRecordRequestSchema.parse({
      domain: args.domain,
      email: args.email,
      apply_fields: args.apply_fields,
      overwrite: args.overwrite,
    });
    return runtime.enrichRecord(ctx, objectSlug, recordId, parsed);
  }

  if (name === 'crm_classify_reply_intent') {
    if (!runtime.classifyReplyIntent) {
      throw new CrmDomainError(503, 'REPLY_AGENT_UNAVAILABLE', 'Reply-intent agent not attached to MCP runtime');
    }
    const parsed = classifyReplyRequestSchema.parse(args);
    return runtime.classifyReplyIntent(ctx, {
      fromEmail: parsed.from_email,
      subject: parsed.subject,
      bodyText: parsed.body_text,
      dealId: parsed.deal_id,
      personId: parsed.person_id,
      threadId: parsed.thread_id,
      externalMessageId: parsed.external_message_id,
    });
  }

  if (name === 'crm_composite') {
    const parsed = compositeRequestSchema.parse(args);
    const out = await runtime.repo.executeComposite(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_composite_executed', {
      operation_count: parsed.operations.length,
    });
    return out;
  }

  if (name === 'crm_create_task') {
    const parsed = createTaskRequestSchema.parse(args);
    const task = await runtime.repo.createTask(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_task_created', {
      task_id: String(task.id),
      object_slug: task.object_slug ?? null,
      record_id: task.record_id ?? null,
      title: String(task.title),
    });
    return { task };
  }

  if (name === 'crm_log_activity') {
    const parsed = createActivityRequestSchema.parse(args);
    const activity = await runtime.repo.createActivity(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_activity_created', {
      activity_id: String(activity.id),
      object_slug: String(activity.object_slug),
      record_id: String(activity.record_id),
      kind: String(activity.kind),
    });
    return { activity };
  }

  if (name === 'crm_create_link') {
    const parsed = createLinkRequestSchema.parse(args);
    const link = await runtime.repo.createLink(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_link_created', {
      relation_slug: parsed.relation_slug,
      source_record_id: parsed.source_record_id,
      target_record_id: parsed.target_record_id,
      role: parsed.role ?? null,
    });
    return { link };
  }

  if (name === 'crm_create_quote') {
    const dealId = String(args.deal_id ?? '');
    const parsed = createQuoteRequestSchema.parse({
      title: args.title,
      currency: args.currency ?? 'USD',
      price_list_ref: args.price_list_ref,
      recipient_email: args.recipient_email,
      expires_at: args.expires_at,
      line_items: args.line_items,
      sync_to_deal: args.sync_to_deal,
    });
    const out = await runtime.repo.createQuote(ctx, dealId, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_quote_created', {
      quote_id: String(out.quote.id),
      deal_id: dealId,
      version_num: Number(out.quote.version_num),
      total_cents: Number(out.quote.total_cents),
      currency: String(out.quote.currency),
    });
    return out;
  }

  if (name === 'crm_mint_portal_link') {
    if (!runtime.phase2) {
      throw new CrmDomainError(503, 'PORTALS_UNAVAILABLE', 'Portal repository not attached to MCP runtime');
    }
    const action = typeof args.action === 'string' ? args.action : 'mint';
    if (action === 'list') {
      const rawKind = typeof args.kind === 'string' ? args.kind : undefined;
      const kind =
        rawKind === 'quote_room' || rawKind === 'lead_form' || rawKind === 'booking_link' ? rawKind : undefined;
      const portals = await runtime.phase2.listPortalTokens(ctx, kind);
      return { portals };
    }
    if (action === 'revoke') {
      const portalId = String(args.portal_id ?? '').trim();
      if (!portalId) {
        throw new CrmDomainError(400, 'INVALID_INPUT', 'portal_id is required when action=revoke');
      }
      const portal = await runtime.phase2.revokePortalToken(ctx, portalId);
      return { revoked: true, portal };
    }
    const { action: _action, portal_id: _pid, ...mintPayload } = args;
    const parsed = createPortalTokenRequestSchema.parse(mintPayload);
    const secret = runtime.portalSigningSecret ?? runtime.replySigningSecret;
    const minted = mintSignedPortalToken(ctx.orgId, secret);
    const expiresAt = new Date(Date.now() + parsed.expires_in_hours * 3_600_000).toISOString();
    const portal = await runtime.phase2.createPortalToken(ctx, {
      kind: parsed.kind,
      slug: parsed.slug,
      target_object_slug: parsed.target_object_slug,
      target_record_id: parsed.target_record_id,
      tokenSha256: minted.tokenSha256,
      expiresAt,
      config: parsed.config,
    });
    const prefix = parsed.kind === 'quote_room' ? '/q/' : parsed.kind === 'lead_form' ? '/apply/' : '/book/';
    const portalPath = `${prefix}${minted.rawToken}`;
    const portalBase = runtime.portalsBaseUrl?.replace(/\/+$/, '');
    const portalUrl = portalBase ? `${portalBase}${portalPath}` : undefined;
    return {
      token: minted.rawToken,
      portal_path: portalPath,
      ...(portalUrl ? { portal_url: portalUrl } : {}),
      ...(portalUrl && parsed.kind === 'lead_form' ? { embed_iframe_url: `${portalUrl}?embed=1` } : {}),
      portal,
    };
  }

  // === HIGH-RISK / DESTRUCTIVE ACTION-LEDGER-GOVERNED TOOLS ===
  if (name === 'crm_create_record') {
    const objectSlug = String(args.object ?? '');
    const data = (args.data && typeof args.data === 'object' ? args.data : {}) as Record<string, unknown>;
    const record = await runtime.repo.createRecord(ctx, objectSlug, data);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_record_created', {
      object_slug: objectSlug,
      record_id: String(record.id),
      title: String(record.title ?? record.name ?? record.primary_email_norm ?? record.id),
    });
    return { record };
  }

  if (name === 'crm_update_record') {
    const objectSlug = String(args.object ?? '');
    const recordId = String(args.id ?? '');
    const patch = (args.patch && typeof args.patch === 'object' ? args.patch : {}) as Record<string, unknown>;
    const record = await runtime.repo.updateRecord(ctx, objectSlug, recordId, patch);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_record_updated', {
      object_slug: objectSlug,
      record_id: String(record.id),
    });
    return { record };
  }

  if (name === 'crm_queue_proposal') {
    if (!runtime.queueProposal) {
      throw new CrmDomainError(501, 'PROPOSALS_NOT_CONFIGURED', 'Agent proposal inbox is not enabled on this server');
    }
    if (args && typeof args === 'object' && (args as Record<string, unknown>).kind === 'cadence_send') {
      throw new CrmDomainError(
        403,
        'CADENCE_PROPOSAL_SYSTEM_ONLY',
        "Proposals with kind 'cadence_send' are system-managed by the cadence worker and cannot be queued externally.",
      );
    }
    const parsed = queueAgentProposalRequestSchema.parse(args);
    const proposal = await runtime.queueProposal(ctx, {
      kind: parsed.kind,
      intent: parsed.intent,
      confidenceBps: parsed.confidence_bps,
      risk: parsed.risk,
      objectSlug: parsed.object_slug,
      recordId: parsed.record_id,
      dealId: parsed.deal_id,
      personId: parsed.person_id,
      headline: parsed.headline,
      rationale: parsed.rationale,
      draftReplySubject: parsed.draft_reply_subject,
      draftReplyText: parsed.draft_reply_text,
      payload: parsed.payload,
    });
    await emitMcpEvent(runtime, ctx.orgId, 'crm_agent_proposal_created', {
      proposal_id: String(proposal.id),
      kind: parsed.kind,
      risk: parsed.risk,
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      headline: parsed.headline,
    });
    return { proposal, inbox_url: '/today' };
  }

  if (name === 'crm_claim_record') {
    if (!runtime.claimLease) {
      throw new CrmDomainError(501, 'COORDINATION_NOT_CONFIGURED', 'Record leases are not enabled on this server');
    }
    const parsed = claimAgentLeaseSchema.parse(args);
    const lease = await runtime.claimLease(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_record_lease_claimed', {
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      purpose: parsed.purpose,
    });
    return { lease };
  }

  if (name === 'crm_release_record') {
    if (!runtime.releaseLease) {
      throw new CrmDomainError(501, 'COORDINATION_NOT_CONFIGURED', 'Record leases are not enabled on this server');
    }
    const parsed = releaseAgentLeaseSchema.parse(args);
    const result = await runtime.releaseLease(ctx, parsed);
    if (result.released) {
      await emitMcpEvent(runtime, ctx.orgId, 'crm_record_lease_released', {
        object_slug: parsed.object_slug,
        record_id: parsed.record_id,
      });
    }
    return result;
  }

  if (name === 'crm_log_handoff') {
    if (!runtime.logAgentRun) {
      throw new CrmDomainError(501, 'COORDINATION_NOT_CONFIGURED', 'Agent run logging is not enabled on this server');
    }
    const parsed = logAgentRunSchema.parse(args);
    const run = await runtime.logAgentRun(ctx, parsed);
    if (parsed.handoff_to_agent) {
      await emitMcpEvent(runtime, ctx.orgId, 'crm_agent_handoff', {
        run_id: String(run.id ?? ''),
        from_agent: ctx.agentPrincipal?.slug ?? ctx.actorId,
        to_agent: parsed.handoff_to_agent,
        object_slug: parsed.object_slug ?? null,
        record_id: parsed.record_id ?? null,
        summary: parsed.summary,
      });
    }
    return { run };
  }

  if (name === 'crm_manage_list_entry') {
    const listSlug = String(args.list_slug ?? '');
    const recordId = String(args.record_id ?? '');
    const action = String(args.action ?? 'upsert');
    if (action === 'remove') {
      return runtime.repo.removeListEntry(ctx, listSlug, recordId);
    }
    const entryValues = (args.entry_values && typeof args.entry_values === 'object'
      ? args.entry_values
      : {}) as Record<string, unknown>;
    const entry = await runtime.repo.upsertListEntry(ctx, listSlug, recordId, entryValues);
    return { entry };
  }

  if (name === 'crm_enroll_cadence') {
    if (!runtime.enrollCadence) {
      throw new CrmDomainError(501, 'CADENCE_NOT_CONFIGURED', 'Cadence enrollment is not enabled on this server');
    }
    const parsed = enrollCadenceRequestSchema.parse(args);
    const run = await runtime.enrollCadence(ctx, {
      ...parsed,
      origin_actor_type: 'agent',
    });
    return { run };
  }

  if (name === 'crm_manage_documents') {
    const action = String(args.action ?? 'list');
    const objectSlug = String(args.object_slug ?? '');
    const recordId = String(args.record_id ?? '');
    if (action === 'list') {
      if (!runtime.listDealDocuments) {
        throw new CrmDomainError(501, 'DOCUMENTS_NOT_CONFIGURED', 'Document vault is not enabled on this server');
      }
      const documents = await runtime.listDealDocuments(ctx, objectSlug, recordId);
      return { documents };
    }
    if (!runtime.createDealDocument) {
      throw new CrmDomainError(501, 'DOCUMENTS_NOT_CONFIGURED', 'Document vault is not enabled on this server');
    }
    const parsed = createDealDocumentSchema.parse({
      title: args.title,
      doc_kind: args.doc_kind,
      storage_ref: args.storage_ref,
      content_type: args.content_type,
      byte_size: args.byte_size,
      share_with_buyer_portal: args.share_with_buyer_portal,
    });
    const document = await runtime.createDealDocument(ctx, objectSlug, recordId, parsed);
    return { document };
  }

  if (name === 'crm_list_saved_views') {
    const objectSlug = typeof args.object_slug === 'string' && args.object_slug.trim() ? args.object_slug.trim() : undefined;
    const views = runtime.listViews
      ? await runtime.listViews(ctx, objectSlug)
      : await runtime.repo.listViews(ctx, objectSlug);
    return { views };
  }

  if (name === 'crm_scan_duplicates') {
    const objectSlug = String(args.object ?? 'company');
    const minScoreBps = typeof args.min_score_bps === 'number' ? args.min_score_bps : 6500;
    const limit = typeof args.limit === 'number' ? args.limit : 25;
    const candidates = runtime.scanDuplicates
      ? await runtime.scanDuplicates(ctx, objectSlug, { minScoreBps, limit })
      : await runtime.repo.findDuplicateCandidates(ctx, objectSlug, { minScoreBps, limit });
    return { object_slug: objectSlug, candidates };
  }

  if (name === 'crm_list_inbox_threads') {
    if (!runtime.listInboxThreads) {
      throw new CrmDomainError(501, 'INBOX_NOT_CONFIGURED', 'Team inbox is not enabled on this server');
    }
    const limit = typeof args.limit === 'number' ? args.limit : 50;
    const direction = typeof args.direction === 'string' ? args.direction : 'all';
    const rawThreads = await runtime.listInboxThreads(ctx, { limit });
    const threads =
      direction === 'inbound' || direction === 'outbound'
        ? rawThreads.filter((t) => t.latest_direction === direction)
        : rawThreads;
    return { threads };
  }

  if (name === 'crm_get_revenue_report') {
    if (!runtime.getRevenueReport) {
      throw new CrmDomainError(501, 'REVENUE_REPORT_NOT_CONFIGURED', 'Revenue report bundle is not enabled on this server');
    }
    const quarter = typeof args.quarter === 'string' && args.quarter.trim() ? args.quarter.trim() : undefined;
    const currency = typeof args.currency === 'string' && args.currency.trim() ? args.currency.trim() : undefined;
    return runtime.getRevenueReport(ctx, { quarter, currency });
  }

  if (name === 'crm_manage_email_templates') {
    const action = String(args.action ?? 'list');
    if (action === 'list') {
      if (!runtime.listEmailTemplates) {
        throw new CrmDomainError(501, 'TEMPLATES_NOT_CONFIGURED', 'Email templates are not enabled on this server');
      }
      const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined;
      const templates = await runtime.listEmailTemplates(ctx, category);
      return { templates };
    }
    if (action === 'render') {
      if (!runtime.listEmailTemplates) {
        throw new CrmDomainError(501, 'TEMPLATES_NOT_CONFIGURED', 'Email templates are not enabled on this server');
      }
      const slug = String(args.slug ?? '').trim();
      const templates = await runtime.listEmailTemplates(ctx);
      const found = templates.find((t) => String(t.slug) === slug);
      if (!found) {
        throw new CrmDomainError(404, 'TEMPLATE_NOT_FOUND', `Email template '${slug}' not found`);
      }
      const rawVars = (args.variables && typeof args.variables === 'object' ? args.variables : {}) as Record<string, unknown>;
      const strVars: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawVars)) {
        if (v !== undefined && v !== null) strVars[k] = String(v);
      }
      return {
        slug,
        subject: renderTemplateVariables(String(found.subject_template ?? ''), strVars),
        body: renderTemplateVariables(String(found.body_template ?? ''), strVars),
      };
    }
    if (action === 'delete') {
      if (!runtime.deleteEmailTemplate) {
        throw new CrmDomainError(501, 'TEMPLATES_NOT_CONFIGURED', 'Email templates are not enabled on this server');
      }
      const slug = String(args.slug ?? '').trim();
      if (!slug) throw new CrmDomainError(422, 'INVALID_REQUEST', 'slug is required to delete a template');
      return runtime.deleteEmailTemplate(ctx, slug);
    }
    if (!runtime.upsertEmailTemplate) {
      throw new CrmDomainError(501, 'TEMPLATES_NOT_CONFIGURED', 'Email templates are not enabled on this server');
    }
    const parsed = upsertEmailTemplateSchema.parse({
      slug: args.slug,
      name: args.name,
      category: args.category,
      subject_template: args.subject_template,
      body_template: args.body_template,
    });
    const variables = extractTemplateVariables(`${parsed.subject_template}\n${parsed.body_template}`);
    const template = await runtime.upsertEmailTemplate(ctx, { ...parsed, variables });
    return { template };
  }

  if (name === 'crm_run_custom_analytics') {
    if (!runtime.runCustomAnalytics) {
      throw new CrmDomainError(501, 'ANALYTICS_NOT_CONFIGURED', 'Custom analytics engine is not enabled on this server');
    }
    const parsed = customAnalyticsQuerySchema.parse(args);
    const result = await runtime.runCustomAnalytics(ctx, parsed);
    return { result };
  }

  if (name === 'crm_list_rbac_policies') {
    if (!runtime.listRbacPolicies) {
      throw new CrmDomainError(501, 'RBAC_NOT_CONFIGURED', 'Custom RBAC policies are not enabled on this server');
    }
    return runtime.listRbacPolicies(ctx);
  }

  if (name === 'crm_list_playbook_rules') {
    if (!runtime.listPlaybookRulesAndWidgets) {
      throw new CrmDomainError(501, 'RULES_NOT_CONFIGURED', 'Playbook rules are not enabled on this server');
    }
    return runtime.listPlaybookRulesAndWidgets(ctx);
  }

  if (name === 'crm_get_estate_signals') {
    if (!runtime.getEstateSignals) {
      throw new CrmDomainError(501, 'ESTATE_SIGNALS_NOT_CONFIGURED', 'Estate signals are not enabled on this server');
    }
    return runtime.getEstateSignals(ctx, String(args.object_slug ?? 'deal'), String(args.record_id ?? ''));
  }

  if (name === 'crm_manage_deal_room') {
    if (!runtime.manageDealRoom) {
      throw new CrmDomainError(501, 'DEAL_ROOM_NOT_CONFIGURED', 'Deal room 2.0 is not enabled on this server');
    }
    return runtime.manageDealRoom(ctx, args);
  }

  if (name === 'crm_run_deal_desk_autopilot') {
    if (!runtime.runDealDeskAutopilot) {
      throw new CrmDomainError(501, 'AUTOPILOT_NOT_CONFIGURED', 'Deal desk autopilot is not enabled on this server');
    }
    return runtime.runDealDeskAutopilot(ctx, args);
  }

  if (name === 'crm_ingest_provider_transcript') {
    if (!runtime.ingestProviderTranscript) {
      throw new CrmDomainError(501, 'TRANSCRIPTS_NOT_CONFIGURED', 'Provider transcript ingestion is not enabled on this server');
    }
    return runtime.ingestProviderTranscript(ctx, args);
  }

  if (name === 'crm_list_notifications') {
    if (!runtime.listNotifications) {
      throw new CrmDomainError(501, 'NOTIFICATIONS_NOT_CONFIGURED', 'Rep notifications are not enabled on this server');
    }
    return runtime.listNotifications(ctx, {
      unreadOnly: Boolean(args.unread_only),
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
  }

  if (name === 'crm_manage_sequence_templates') {
    if (!runtime.manageSequenceTemplates) {
      throw new CrmDomainError(501, 'SEQUENCES_NOT_CONFIGURED', 'Sequence templates are not enabled on this server');
    }
    return runtime.manageSequenceTemplates(ctx, args);
  }

  if (name === 'crm_get_transcript_webhook_config') {
    if (!runtime.getTranscriptWebhookConfig) {
      throw new CrmDomainError(501, 'TRANSCRIPTS_NOT_CONFIGURED', 'Transcript webhook configuration is not enabled on this server');
    }
    return runtime.getTranscriptWebhookConfig(ctx);
  }

  if (name === 'crm_manage_cadence_run') {
    if (!runtime.manageCadenceRun) {
      throw new CrmDomainError(501, 'CADENCE_NOT_CONFIGURED', 'Cadence lifecycle controls are not enabled on this server');
    }
    const action = String(args.action ?? '');
    if (action !== 'pause' && action !== 'resume' && action !== 'cancel') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'pause', 'resume', or 'cancel'");
    }
    return runtime.manageCadenceRun(ctx, {
      cadence_run_id: String(args.cadence_run_id ?? ''),
      action,
      reason: typeof args.reason === 'string' ? args.reason : undefined,
    });
  }

  if (name === 'crm_get_worker_status') {
    if (!runtime.getWorkerStatus) {
      throw new CrmDomainError(501, 'WORKERS_NOT_CONFIGURED', 'Durable worker status is not enabled on this server');
    }
    return runtime.getWorkerStatus(ctx);
  }

  if (name === 'crm_ask_revenue_agent') {
    if (!runtime.askRevenueAgent) {
      throw new CrmDomainError(501, 'ASK_AGENT_NOT_CONFIGURED', 'Grounded Ask & Act Revenue Agent is not enabled on this server');
    }
    const question = String(args.question ?? '').trim();
    if (!question) throw new CrmDomainError(422, 'INVALID_REQUEST', 'question is required');
    return runtime.askRevenueAgent(ctx, {
      question,
      route_context: typeof args.route_context === 'string' ? args.route_context : undefined,
      record_object_slug: typeof args.record_object_slug === 'string' ? args.record_object_slug : undefined,
      record_id: typeof args.record_id === 'string' ? args.record_id : undefined,
    });
  }

  if (name === 'crm_list_capture_suggestions') {
    if (!runtime.listCaptureSuggestions) {
      throw new CrmDomainError(501, 'CAPTURE_NOT_CONFIGURED', 'Auto-capture suggestions are not enabled on this server');
    }
    const status = typeof args.status === 'string' ? (args.status as 'pending' | 'accepted' | 'dismissed' | 'all') : 'pending';
    return runtime.listCaptureSuggestions(ctx, {
      status,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
  }

  if (name === 'crm_scan_auto_capture') {
    if (!runtime.scanAutoCapture) {
      throw new CrmDomainError(501, 'CAPTURE_NOT_CONFIGURED', 'Auto-capture scanning is not enabled on this server');
    }
    return runtime.scanAutoCapture(ctx, {
      lookback_days: typeof args.lookback_days === 'number' ? args.lookback_days : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
  }

  if (name === 'crm_resolve_capture_suggestion') {
    if (!runtime.resolveCaptureSuggestion) {
      throw new CrmDomainError(501, 'CAPTURE_NOT_CONFIGURED', 'Auto-capture resolution is not enabled on this server');
    }
    const action = String(args.action ?? '');
    if (action !== 'accept' && action !== 'dismiss' && action !== 'accept_batch') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'accept', 'dismiss', or 'accept_batch'");
    }
    return runtime.resolveCaptureSuggestion(ctx, {
      action,
      suggestion_id: typeof args.suggestion_id === 'string' ? args.suggestion_id : undefined,
      ids: Array.isArray(args.ids) ? args.ids.map(String) : undefined,
      min_confidence: typeof args.min_confidence === 'number' ? args.min_confidence : undefined,
    });
  }

  if (name === 'crm_update_inbox_thread_state') {
    if (!runtime.updateInboxThreadState) {
      throw new CrmDomainError(501, 'INBOX_COLLAB_NOT_CONFIGURED', 'Shared inbox thread collaboration is not enabled on this server');
    }
    const threadKey = String(args.thread_key ?? '').trim();
    if (!threadKey) throw new CrmDomainError(422, 'INVALID_REQUEST', 'thread_key is required');
    return runtime.updateInboxThreadState(ctx, threadKey, {
      status: typeof args.status === 'string' ? (args.status as 'open' | 'snoozed' | 'closed') : undefined,
      assignee_actor_id:
        args.assignee_actor_id === null
          ? null
          : typeof args.assignee_actor_id === 'string'
            ? args.assignee_actor_id
            : undefined,
      priority: typeof args.priority === 'string' ? (args.priority as 'normal' | 'high' | 'urgent') : undefined,
      snoozed_until:
        args.snoozed_until === null
          ? null
          : typeof args.snoozed_until === 'string'
            ? args.snoozed_until
            : undefined,
      tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
    });
  }

  if (name === 'crm_add_inbox_thread_note') {
    if (!runtime.addInboxThreadNote) {
      throw new CrmDomainError(501, 'INBOX_COLLAB_NOT_CONFIGURED', 'Shared inbox notes are not enabled on this server');
    }
    const threadKey = String(args.thread_key ?? '').trim();
    const bodyText = String(args.body_text ?? '').trim();
    if (!threadKey || !bodyText) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'thread_key and body_text are required');
    }
    return runtime.addInboxThreadNote(ctx, threadKey, {
      body_text: bodyText,
      author_name: typeof args.author_name === 'string' ? args.author_name : undefined,
    });
  }

  if (name === 'crm_draft_inbox_copilot_reply') {
    if (!runtime.draftInboxCopilotReply) {
      throw new CrmDomainError(501, 'INBOX_COPILOT_NOT_CONFIGURED', 'Inbox Copilot drafting is not enabled on this server');
    }
    const threadKey = String(args.thread_key ?? '').trim();
    if (!threadKey) throw new CrmDomainError(422, 'INVALID_REQUEST', 'thread_key is required');
    return runtime.draftInboxCopilotReply(ctx, threadKey, {
      tone:
        typeof args.tone === 'string'
          ? (args.tone as 'concise' | 'warm' | 'executive' | 'objection_handle')
          : undefined,
      instruction: typeof args.instruction === 'string' ? args.instruction : undefined,
    });
  }

  if (name === 'crm_list_filesystem') {
    if (!runtime.listFilesystem) throw new CrmDomainError(501, 'FILESYSTEM_NOT_CONFIGURED', 'Knowledge and Skills filesystem is not enabled');
    return runtime.listFilesystem(ctx, {
      root: typeof args.root === 'string' ? args.root : undefined,
      scope: typeof args.scope === 'string' ? args.scope : undefined,
      query: typeof args.query === 'string' ? args.query : undefined,
    });
  }

  if (name === 'crm_read_filesystem') {
    if (!runtime.readFilesystem) throw new CrmDomainError(501, 'FILESYSTEM_NOT_CONFIGURED', 'Knowledge and Skills filesystem is not enabled');
    const p = String(args.path ?? '').trim();
    if (!p) throw new CrmDomainError(422, 'INVALID_REQUEST', 'path is required');
    return runtime.readFilesystem(ctx, p);
  }

  if (name === 'crm_put_filesystem') {
    if (!runtime.putFilesystem) throw new CrmDomainError(501, 'FILESYSTEM_NOT_CONFIGURED', 'Knowledge and Skills filesystem is not enabled');
    const p = String(args.path ?? '').trim();
    const content = typeof args.content_markdown === 'string' ? args.content_markdown : '';
    if (!p || !content) throw new CrmDomainError(422, 'INVALID_REQUEST', 'path and content_markdown are required');
    return runtime.putFilesystem(ctx, {
      path: p,
      title: typeof args.title === 'string' ? args.title : undefined,
      tldr: typeof args.tldr === 'string' ? args.tldr : undefined,
      content_markdown: content,
      decline_code: typeof args.decline_code === 'string' ? args.decline_code : undefined,
    });
  }

  if (name === 'crm_manage_user_memory') {
    if (!runtime.manageUserMemory) throw new CrmDomainError(501, 'MEMORY_NOT_CONFIGURED', 'User agent memory is not enabled');
    const action = String(args.action ?? '');
    if (action !== 'list' && action !== 'add' && action !== 'delete') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list', 'add', or 'delete'");
    }
    return runtime.manageUserMemory(ctx, {
      action,
      kind: typeof args.kind === 'string' ? args.kind : undefined,
      content: typeof args.content === 'string' ? args.content : undefined,
      memory_id: typeof args.memory_id === 'string' ? args.memory_id : undefined,
    });
  }

  if (name === 'crm_get_workspace_policy') {
    if (!runtime.getWorkspacePolicy) throw new CrmDomainError(501, 'POLICY_NOT_CONFIGURED', 'Workspace policies are not enabled');
    return runtime.getWorkspacePolicy(ctx);
  }

  if (name === 'crm_restore_deleted_record') {
    if (!runtime.restoreDeletedRecord) throw new CrmDomainError(501, 'DELETED_ITEMS_NOT_CONFIGURED', 'Deleted items restore is not enabled');
    const action = String(args.action ?? '');
    if (action !== 'list' && action !== 'restore') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list' or 'restore'");
    }
    return runtime.restoreDeletedRecord(ctx, {
      action,
      object_slug: typeof args.object_slug === 'string' ? args.object_slug : undefined,
      record_id: typeof args.record_id === 'string' ? args.record_id : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
  }

  if (name === 'crm_manage_capture_policy') {
    if (!runtime.manageCapturePolicy) throw new CrmDomainError(501, 'CAPTURE_POLICY_NOT_CONFIGURED', 'Capture policies are not enabled');
    const action = String(args.action ?? '');
    if (action !== 'get_policy' && action !== 'list_exclusions' && action !== 'restore_exclusion') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'get_policy', 'list_exclusions', or 'restore_exclusion'");
    }
    return runtime.manageCapturePolicy(ctx, {
      action,
      mailbox_key: typeof args.mailbox_key === 'string' ? args.mailbox_key : undefined,
      exclusion_id: typeof args.exclusion_id === 'string' ? args.exclusion_id : undefined,
    });
  }

  if (name === 'crm_invoke_mcp_connector') {
    if (!runtime.invokeMcpConnector) throw new CrmDomainError(501, 'CONNECTORS_NOT_CONFIGURED', 'Outbound MCP connectors are not enabled');
    const action = String(args.action ?? '');
    if (action !== 'list' && action !== 'discover' && action !== 'invoke') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list', 'discover', or 'invoke'");
    }
    return runtime.invokeMcpConnector(ctx, {
      action,
      connector_slug: typeof args.connector_slug === 'string' ? args.connector_slug : undefined,
      tool_name: typeof args.tool_name === 'string' ? args.tool_name : undefined,
      arguments: args.arguments && typeof args.arguments === 'object' ? (args.arguments as Record<string, unknown>) : undefined,
      warrant_token: typeof args.warrant_token === 'string' ? args.warrant_token : undefined,
    });
  }

  if (name === 'crm_manage_rules_and_formulas') {
    if (!runtime.manageRulesAndFormulas) throw new CrmDomainError(501, 'RULES_NOT_CONFIGURED', 'Validation rules and formulas are not enabled');
    const action = String(args.action ?? '');
    if (action !== 'list' && action !== 'evaluate') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list' or 'evaluate'");
    }
    return runtime.manageRulesAndFormulas(ctx, {
      action,
      object_slug: typeof args.object_slug === 'string' ? args.object_slug : undefined,
      record_id: typeof args.record_id === 'string' ? args.record_id : undefined,
    });
  }

  if (name === 'crm_generate_meeting_prep') {
    if (!runtime.generateMeetingPrep) throw new CrmDomainError(501, 'MEETING_PREP_NOT_CONFIGURED', 'Meeting prep is not enabled');
    const objectSlug = String(args.object_slug ?? '').trim();
    const recordId = String(args.record_id ?? '').trim();
    if (!objectSlug || !recordId) throw new CrmDomainError(422, 'INVALID_REQUEST', 'object_slug and record_id are required');
    return runtime.generateMeetingPrep(ctx, {
      object_slug: objectSlug,
      record_id: recordId,
      booking_id: typeof args.booking_id === 'string' ? args.booking_id : undefined,
      title: typeof args.title === 'string' ? args.title : undefined,
    });
  }

  if (name === 'crm_issue_quote') {
    const quoteId = String(args.quote_id ?? '');
    const recipientEmail = String(args.recipient_email ?? '');
    const quote = await runtime.repo.getQuote(ctx, quoteId);
    assertQuoteIssuable(quote);

    if (!runtime.ledger) {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Agent quote issuance fails closed when Action Ledger is not configured',
      );
    }

    const warrantToken = args.warrant_token ? String(args.warrant_token) : null;
    if (!warrantToken) {
      const binding = buildQuoteIssueWarrantBinding(quote, recipientEmail);
      const proposal = await runtime.ledger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        amountCents: Number(quote.total_cents),
        currency: String(quote.currency),
        idempotencyKey: `crm:issue_quote:${quoteId}`,
      });
      if (proposal.status === 'pending_approval') {
        await runtime.repo.markQuotePendingApproval(ctx, quoteId, {
          ledgerActionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
        });
        await emitMcpEvent(runtime, ctx.orgId, 'crm_approval_requested', {
          kind: 'quote_issue',
          quote_id: quoteId,
          deal_id: String(quote.deal_id),
          action_id: proposal.actionId,
          approval_url: proposal.approvalUrl,
        });
        return {
          governed: 'pending_approval',
          actionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
          next_action: 'Wait for human approval in Today / Action Ledger Cockpit or Slack, then re-invoke with warrant_token.',
        };
      }
      if (proposal.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied quote issuance: ${proposal.reason}`);
      }
      const sent = await executeGovernedQuoteSend(runtime, ctx, quote, recipientEmail, proposal.warrantToken);
      if (!sent.simulated) {
        await emitMcpEvent(runtime, ctx.orgId, 'crm_quote_issued', {
          quote_id: quoteId,
          deal_id: String(quote.deal_id),
          ledger_receipt_id: sent.ledgerReceiptId,
        });
      }
      return sent;
    }

    const sent = await executeGovernedQuoteSend(runtime, ctx, quote, recipientEmail, warrantToken);
    if (!sent.simulated) {
      await emitMcpEvent(runtime, ctx.orgId, 'crm_quote_issued', {
        quote_id: quoteId,
        deal_id: String(quote.deal_id),
        ledger_receipt_id: sent.ledgerReceiptId,
      });
    }
    return sent;
  }

  if (name === 'crm_advance_deal_stage') {
    const dealId = String(args.deal_id ?? '');
    const targetStage = String(args.stage_slug ?? '');
    const extraPatch = (args.patch && typeof args.patch === 'object' ? args.patch : {}) as Record<string, unknown>;
    const patch = { ...extraPatch, stage_slug: targetStage };
    const before = (await runtime.repo.getRecord(ctx, 'deal', dealId)).record;
    const warrantToken = args.warrant_token ? String(args.warrant_token) : null;
    const binding = buildRecordUpdateWarrantBinding({
      objectSlug: 'deal',
      recordId: String(before.id ?? dealId),
      subject: `org:${ctx.orgId}`,
      patch,
    });

    let hasApprovalWarrant = false;
    let ledgerActionId: string | null = null;
    if (warrantToken) {
      if (!runtime.ledger) {
        throw new CrmDomainError(403, 'LEDGER_REQUIRED', 'Action Ledger is required to verify deal stage warrants');
      }
      const verified = await runtime.ledger.verifyWarrant(warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid warrant');
      }
      hasApprovalWarrant = true;
      ledgerActionId = verified.actionId;
    }

    try {
      const record = await runtime.repo.updateRecord(ctx, 'deal', dealId, patch, { hasApprovalWarrant });
      if (warrantToken && ledgerActionId && runtime.ledger) {
        await runtime.ledger.complete(ledgerActionId, warrantToken, 'succeeded', String(record.id));
      }
      await emitMcpEvent(runtime, ctx.orgId, 'crm_deal_stage_changed', {
        deal_id: dealId,
        from_stage: String(before.stage_slug),
        to_stage: String(record.stage_slug),
        amount_cents: Number(record.amount_cents ?? 0),
        currency: String(record.currency ?? 'USD'),
      });
      return { record };
    } catch (err) {
      // If Stage-Gate Blueprint requires approval and Action Ledger is configured, propose cleanly!
      if (err instanceof CrmDomainError && err.code === 'APPROVAL_REQUIRED') {
        if (!runtime.ledger) {
          throw new CrmDomainError(
            403,
            'LEDGER_REQUIRED',
            `Advancing deal '${dealId}' to '${targetStage}' requires Action Ledger approval, which is not configured`,
          );
        }
        const proposal = await runtime.ledger.propose({
          action: binding.action,
          target: binding.target,
          subject: binding.subject,
          input: binding.input,
          risk: 'high',
          amountCents: Number(before.amount_cents ?? 0),
          currency: String(before.currency ?? 'USD'),
          idempotencyKey: `crm:advance_stage:${dealId}:${targetStage}:${binding.inputDigest.slice(0, 16)}`,
        });
        if (proposal.status === 'pending_approval') {
          await emitMcpEvent(runtime, ctx.orgId, 'crm_approval_requested', {
            kind: 'deal_stage',
            deal_id: dealId,
            to_stage: targetStage,
            action_id: proposal.actionId,
            approval_url: proposal.approvalUrl,
          });
          return {
            governed: 'pending_approval',
            actionId: proposal.actionId,
            approvalUrl: proposal.approvalUrl,
            next_action: 'Approve in Action Ledger Cockpit or Slack, then re-invoke crm_advance_deal_stage with warrant_token.',
          };
        }
        if (proposal.status === 'denied') {
          throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied stage move: ${proposal.reason}`);
        }
        const record = await runtime.repo.updateRecord(ctx, 'deal', dealId, patch, { hasApprovalWarrant: true });
        const completion = await runtime.ledger.complete(
          proposal.actionId,
          proposal.warrantToken,
          'succeeded',
          String(record.id),
        );
        await emitMcpEvent(runtime, ctx.orgId, 'crm_deal_stage_changed', {
          deal_id: dealId,
          from_stage: String(before.stage_slug),
          to_stage: String(record.stage_slug),
          ledger_receipt_id: completion.receiptId,
        });
        return { record, ledgerActionId: proposal.actionId, ledgerReceiptId: completion.receiptId };
      }
      throw err;
    }
  }

  if (name === 'crm_propose_merge') {
    const objectSlug = String(args.object ?? '');
    const winnerId = String(args.winner_id ?? '');
    const loserId = String(args.loser_id ?? '');
    const reason = args.reason ? String(args.reason) : undefined;

    if (!runtime.ledger) {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Destructive record merges via MCP fail closed when Action Ledger is not configured',
      );
    }

    const warrantToken = args.warrant_token ? String(args.warrant_token) : null;
    const binding = buildWarrantBinding({
      action: 'crm.merge_records',
      target: `${objectSlug}:${winnerId}`,
      subject: `${objectSlug}:${loserId}`,
      input: { objectSlug, winnerId, loserId, reason: reason ?? null },
    });
    if (!warrantToken) {
      const proposal = await runtime.ledger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        idempotencyKey: `crm:merge:${objectSlug}:${winnerId}:${loserId}`,
      });
      if (proposal.status === 'pending_approval') {
        await emitMcpEvent(runtime, ctx.orgId, 'crm_approval_requested', {
          kind: 'record_merge',
          object_slug: objectSlug,
          winner_id: winnerId,
          loser_id: loserId,
          action_id: proposal.actionId,
          approval_url: proposal.approvalUrl,
        });
        return {
          governed: 'pending_approval',
          actionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
          next_action: 'Approve in Action Ledger Cockpit or Slack, then re-invoke crm_propose_merge with warrant_token.',
        };
      }
      if (proposal.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied merge: ${proposal.reason}`);
      }
      const merged = await runtime.repo.mergeRecords(ctx, objectSlug, winnerId, loserId, reason);
      const completion = await runtime.ledger.complete(
        proposal.actionId,
        proposal.warrantToken,
        'succeeded',
        winnerId,
      );
      await emitMcpEvent(runtime, ctx.orgId, 'crm_record_merged', {
        object_slug: objectSlug,
        winner_id: winnerId,
        loser_id: loserId,
        ledger_receipt_id: completion.receiptId,
      });
      return { ...merged, ledgerActionId: proposal.actionId, ledgerReceiptId: completion.receiptId };
    }

    const verified = await runtime.ledger.verifyWarrant(warrantToken, binding.action, {
      target: binding.target,
      subject: binding.subject,
      inputDigest: binding.inputDigest,
    });
    if (!verified.valid) {
      throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid merge warrant');
    }
    const merged = await runtime.repo.mergeRecords(ctx, objectSlug, winnerId, loserId, reason);
    const completion = await runtime.ledger.complete(verified.actionId, warrantToken, 'succeeded', winnerId);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_record_merged', {
      object_slug: objectSlug,
      winner_id: winnerId,
      loser_id: loserId,
      ledger_receipt_id: completion.receiptId,
    });
    return { ...merged, ledgerActionId: verified.actionId, ledgerReceiptId: completion.receiptId };
  }

  const v24Handled = await handleV24McpTool(runtime, ctx, name, args);
  if (v24Handled.handled) {
    return v24Handled.result;
  }

  const v25PipelineResult = await handleV25PipelineMcpTool(runtime, ctx, name, args);
  if (v25PipelineResult !== undefined) {
    return v25PipelineResult;
  }

  throw new CrmDomainError(404, 'UNKNOWN_TOOL', `Unknown MCP tool '${name}'`);
}

export * from './v24-tools.js';
export * from './v25-pipeline-tools.js';

const QUOTE_ROOM_TOKEN_RE = /\/q\/(pt1\.[A-Za-z0-9_-]{1,128}\.[0-9a-f]{24}\.[0-9a-f]{16})(?:[?#]|$)/;

export function assertQuoteIssuable(quote: Record<string, unknown>, nowMs = Date.now()): number | null {
  const status = typeof quote.status === 'string' ? quote.status : '';
  if (status === 'expired') {
    throw new CrmDomainError(409, 'QUOTE_EXPIRED', 'Cannot issue an expired quote');
  }
  if (status === 'accepted' || status === 'superseded') {
    throw new CrmDomainError(
      409,
      'QUOTE_NOT_ISSUABLE',
      `Quote cannot be issued in terminal status '${status}'`,
    );
  }
  if (status && status !== 'draft' && status !== 'pending_approval' && status !== 'sent') {
    throw new CrmDomainError(
      409,
      'QUOTE_NOT_ISSUABLE',
      `Quote cannot be issued in status '${status}'`,
    );
  }
  const quoteExpMs = quote.expires_at ? Date.parse(String(quote.expires_at)) : NaN;
  if (Number.isFinite(quoteExpMs)) {
    if (quoteExpMs <= nowMs) {
      throw new CrmDomainError(409, 'QUOTE_EXPIRED', 'Cannot issue an expired quote');
    }
    return quoteExpMs;
  }
  return null;
}

function isSimulatedMailResult(sent: {
  provider?: string;
  simulated?: boolean;
  shadow?: boolean;
}): boolean {
  return (
    sent.provider === 'sandbox' ||
    sent.provider === 'shadow_sink' ||
    sent.provider === 'shadow' ||
    sent.simulated === true ||
    sent.shadow === true
  );
}

async function resolveQuoteRoomLinks(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
): Promise<{ buyerRoomUrl: string | null; pdfUrl: string | null; token: string | null; reused: boolean }> {
  const nowMs = Date.now();
  const quoteExpMs = assertQuoteIssuable(quote, nowMs);
  if (runtime.ensureQuoteRoomLinks) {
    return runtime.ensureQuoteRoomLinks(ctx, quote);
  }
  if (!runtime.phase2) {
    return { buyerRoomUrl: null, pdfUrl: null, token: null, reused: false };
  }
  const secret = runtime.portalSigningSecret ?? runtime.replySigningSecret;
  if (!secret) {
    return { buyerRoomUrl: null, pdfUrl: null, token: null, reused: false };
  }
  const portalsBase = (runtime.portalsBaseUrl ?? 'https://portals.crm.archwayai.com').replace(/\/+$/, '');
  const apiBase = (runtime.publicBaseUrl ?? 'https://api.crm.archwayai.com').replace(/\/+$/, '');
  const quoteId = String(quote.id);

  const existingUrl = typeof quote.buyer_room_url === 'string' ? quote.buyer_room_url.trim() : '';
  const match = QUOTE_ROOM_TOKEN_RE.exec(existingUrl);
  if (match?.[1]) {
    const existingRawToken = match[1];
    const verified = verifySignedPortalToken(existingRawToken, secret);
    if (verified.ok && verified.orgId === ctx.orgId) {
      const active =
        typeof runtime.phase2.findActiveQuoteRoomToken === 'function'
          ? await runtime.phase2.findActiveQuoteRoomToken(ctx, quoteId, verified.tokenSha256)
          : null;
      const activeExpMs = active?.expires_at ? Date.parse(String(active.expires_at)) : NaN;
      const withinQuoteExpiry =
        quoteExpMs === null || (Number.isFinite(activeExpMs) && activeExpMs <= quoteExpMs);
      if (active && withinQuoteExpiry) {
        return {
          buyerRoomUrl: `${portalsBase}/q/${existingRawToken}`,
          pdfUrl: `${apiBase}/v1/public/quotes/${encodeURIComponent(existingRawToken)}/pdf`,
          token: existingRawToken,
          reused: true,
        };
      }
    }
  }

  const minted = mintSignedPortalToken(ctx.orgId, secret);
  const defaultExpMs = nowMs + 24 * 14 * 3_600_000;
  const expiresAt = new Date(quoteExpMs !== null ? quoteExpMs : defaultExpMs).toISOString();

  await runtime.phase2.createPortalToken(ctx, {
    kind: 'quote_room',
    slug: `quote_v${String(quote.version_num ?? 1)}_${quoteId.slice(0, 8)}`,
    target_object_slug: 'quote',
    target_record_id: quoteId,
    tokenSha256: minted.tokenSha256,
    expiresAt,
    config: { auto_created_on_issue: true },
  });

  return {
    buyerRoomUrl: `${portalsBase}/q/${minted.rawToken}`,
    pdfUrl: `${apiBase}/v1/public/quotes/${encodeURIComponent(minted.rawToken)}/pdf`,
    token: minted.rawToken,
    reused: false,
  };
}

async function loadQuoteLineItemsForEmail(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
): Promise<QuoteEmailLineItem[]> {
  if (typeof runtime.repo.listQuoteLineItems === 'function') {
    return runtime.repo.listQuoteLineItems(ctx, String(quote.id));
  }
  if (Array.isArray(quote.line_items)) {
    return quote.line_items as QuoteEmailLineItem[];
  }
  return [];
}

export async function deliverQuoteProposalEmail(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
  recipientEmail: string,
  opts: {
    idempotencyKey: string;
    ledgerActionId: string;
    ledgerReceiptId?: string;
    restIdempotencyKey?: string | null;
    onBeforeCommitTx?: (
      client: Parameters<NonNullable<Parameters<CrmRepository['markQuoteIssued']>[2]['onBeforeCommitTx']>>[0],
      committedResponse: Record<string, unknown>,
    ) => Promise<void>;
    onMailSent?: (sent: { provider: string; messageId: string; replyTo: string | null }) => Promise<{
      ledgerReceiptId: string;
    }>;
  },
): Promise<Record<string, unknown>> {
  const quoteId = String(quote.id);
  assertQuoteIssuable(quote);
  const replyTo = buildSignedRecordReplyTo(
    ctx.orgId,
    'quote',
    quoteId,
    runtime.replyToDomain,
    runtime.replySigningSecret,
  );

  const [links, lineItems] = await Promise.all([
    resolveQuoteRoomLinks(runtime, ctx, quote),
    loadQuoteLineItemsForEmail(runtime, ctx, quote),
  ]);

  const rendered = buildQuoteProposalEmail({
    quote: {
      title: String(quote.title ?? ''),
      version_num: (quote.version_num as number | string) ?? 1,
      total_cents: quote.total_cents as number | string | null | undefined,
      currency: typeof quote.currency === 'string' ? quote.currency : null,
      expires_at: quote.expires_at as string | Date | null | undefined,
    },
    lineItems,
    buyerRoomUrl: links.buyerRoomUrl,
    pdfUrl: links.pdfUrl,
  });

  const attemptedAt = new Date().toISOString();
  const priorDeliveryStatus = String(quote.delivery_status ?? '');
  if (priorDeliveryStatus === 'delivery_uncertain' || priorDeliveryStatus === 'queued') {
    throw new CrmDomainError(
      409,
      'QUOTE_DELIVERY_UNCERTAIN',
      `Quote '${quoteId}' already has an in-flight or uncertain email dispatch (${priorDeliveryStatus}). Reconcile delivery status in Delivery Health before retrying.`,
      {
        quote_id: quoteId,
        delivery_status: priorDeliveryStatus,
        reconciliation_required: true,
      },
    );
  }
  if (typeof runtime.repo.reserveQuoteIssueDispatch === 'function') {
    await runtime.repo.reserveQuoteIssueDispatch(ctx, quoteId, {
      ledgerActionId: opts.ledgerActionId,
      restIdempotencyKey: opts.restIdempotencyKey ?? null,
      provider: runtime.mail.provider ?? 'unknown',
      recipientEmail,
      buyerRoomUrl: links.buyerRoomUrl,
      pdfUrl: links.pdfUrl,
      attemptedAt,
    });
  }
  let sent;
  try {
    sent = await runtime.mail.send({
      to: [recipientEmail],
      from: runtime.mailFrom,
      replyTo,
      subject: rendered.subject,
      text: rendered.text,
      ...(rendered.html ? { html: rendered.html } : {}),
      category: 'quote_proposal',
      idempotencyKey: opts.idempotencyKey,
      orgId: ctx.orgId,
      tags: { org_id: ctx.orgId, deal_id: String(quote.deal_id), quote_id: quoteId },
    });
  } catch (err) {
    if (typeof runtime.repo.recordQuoteDeliveryAttempt === 'function') {
      const { classifyMailSendError, transportSupportsProviderIdempotency } = await import('@archwayai/crm-mail');
      const supportsIdem = transportSupportsProviderIdempotency(runtime.mail);
      const classified = classifyMailSendError(err);
      const nextDeliveryStatus =
        !supportsIdem && !classified.definitePreSendFailure ? 'delivery_uncertain' : 'failed';
      await runtime.repo
        .recordQuoteDeliveryAttempt(ctx, quoteId, {
          attempted_at: attemptedAt,
          provider: runtime.mail.provider ?? 'unknown',
          message_id: null,
          delivery_status: nextDeliveryStatus,
          recipient_email: recipientEmail,
          buyer_room_url: links.buyerRoomUrl,
          pdf_url: links.pdfUrl,
          error: err instanceof Error ? err.message : String(err),
          ledger_action_id: opts.ledgerActionId,
          ledger_receipt_id: null,
        })
        .catch(() => {});
    }
    throw err;
  }

  const resolvedReceipt = opts.onMailSent
    ? (await opts.onMailSent(sent)).ledgerReceiptId
    : opts.ledgerReceiptId ?? `direct_rcpt_${Date.now()}`;

  if (isSimulatedMailResult(sent as { provider?: string; simulated?: boolean; shadow?: boolean })) {
    const attempt = {
      attempted_at: attemptedAt,
      provider: sent.provider,
      message_id: sent.messageId,
      delivery_status: 'simulated' as const,
      recipient_email: recipientEmail,
      buyer_room_url: links.buyerRoomUrl,
      pdf_url: links.pdfUrl,
      error: null,
      ledger_action_id: opts.ledgerActionId,
      ledger_receipt_id: resolvedReceipt,
    };
    const buildSimResult = (updatedQuote: Record<string, unknown>) => ({
      status: String(updatedQuote.status ?? quote.status ?? 'draft'),
      delivery_status: 'simulated',
      simulated: true,
      quoteId,
      quote: updatedQuote,
      buyer_room_url: links.buyerRoomUrl,
      pdf_url: links.pdfUrl,
      provider: sent.provider,
      providerMessageId: sent.messageId,
      replyTo: sent.replyTo,
      ledgerActionId: opts.ledgerActionId,
      ledgerReceiptId: resolvedReceipt,
    });
    const updated =
      typeof runtime.repo.recordQuoteDeliveryAttempt === 'function'
        ? await runtime.repo.recordQuoteDeliveryAttempt(
            { ...ctx, ledgerReceiptId: resolvedReceipt },
            quoteId,
            attempt,
            {
              restIdempotencyKey: opts.restIdempotencyKey ?? null,
              ...(opts.onBeforeCommitTx
                ? {
                    onBeforeCommitTx: (client, committedQuote) =>
                      opts.onBeforeCommitTx!(client, buildSimResult(committedQuote)),
                  }
                : {}),
            },
          )
        : {
            ...quote,
            delivery_status: 'simulated',
            buyer_room_url: links.buyerRoomUrl,
            provider_message_id: sent.messageId,
            ledger_action_id: opts.ledgerActionId,
            ledger_receipt_id: resolvedReceipt,
          };

    return buildSimResult(updated);
  }

  const buildLiveResult = (updatedQuote: Record<string, unknown>) => ({
    status: String(updatedQuote.status ?? 'sent'),
    delivery_status: 'provider_accepted',
    simulated: false,
    quoteId,
    quote: updatedQuote,
    buyer_room_url: links.buyerRoomUrl,
    pdf_url: links.pdfUrl,
    provider: sent.provider,
    providerMessageId: sent.messageId,
    replyTo: sent.replyTo,
    ledgerActionId: opts.ledgerActionId,
    ledgerReceiptId: resolvedReceipt,
  });

  const updated = await runtime.repo.markQuoteIssued(
    { ...ctx, ledgerReceiptId: resolvedReceipt },
    quoteId,
    {
      ledgerActionId: opts.ledgerActionId,
      ledgerReceiptId: resolvedReceipt,
      providerMessageId: sent.messageId,
      deliveryStatus: 'provider_accepted',
      provider: sent.provider,
      recipientEmail,
      buyerRoomUrl: links.buyerRoomUrl,
      pdfUrl: links.pdfUrl,
      attemptedAt,
      restIdempotencyKey: opts.restIdempotencyKey ?? null,
      ...(opts.onBeforeCommitTx
        ? {
            onBeforeCommitTx: (client, committedQuote) =>
              opts.onBeforeCommitTx!(client, buildLiveResult(committedQuote)),
          }
        : {}),
    },
  );

  return buildLiveResult(updated);
}

export async function executeGovernedQuoteSend(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
  recipientEmail: string,
  warrantToken: string,
  opts?: {
    restIdempotencyKey?: string | null;
    onBeforeCommitTx?: (
      client: Parameters<NonNullable<Parameters<CrmRepository['markQuoteIssued']>[2]['onBeforeCommitTx']>>[0],
      committedResponse: Record<string, unknown>,
    ) => Promise<void>;
  },
): Promise<Record<string, unknown>> {
  if (!runtime.ledger) {
    throw new CrmDomainError(403, 'LEDGER_REQUIRED', 'Action Ledger is required for governed quote issuance');
  }
  const binding = buildQuoteIssueWarrantBinding(quote, recipientEmail);
  const verified = await runtime.ledger.verifyWarrant(warrantToken, binding.action, {
    target: binding.target,
    subject: binding.subject,
    inputDigest: binding.inputDigest,
  });
  if (!verified.valid) {
    throw new CrmDomainError(403, 'INVALID_WARRANT', `Warrant verification failed: ${verified.reason ?? 'invalid'}`);
  }

  try {
    return await deliverQuoteProposalEmail(runtime, ctx, quote, recipientEmail, {
      idempotencyKey: verified.actionId,
      ledgerActionId: verified.actionId,
      restIdempotencyKey: opts?.restIdempotencyKey ?? null,
      onBeforeCommitTx: opts?.onBeforeCommitTx,
      onMailSent: async (sent) => {
        const completion = await runtime.ledger!.complete(
          verified.actionId,
          warrantToken,
          'succeeded',
          sent.messageId,
        );
        return { ledgerReceiptId: completion.receiptId };
      },
    });
  } catch (err) {
    await runtime.ledger.complete(verified.actionId, warrantToken, 'failed').catch(() => {});
    throw err;
  }
}
