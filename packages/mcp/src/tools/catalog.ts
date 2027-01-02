import {
  claimAgentLeaseSchema,
  classifyReplyRequestSchema,
  compositeRequestSchema,
  createAccountMemorySchema,
  createActivityRequestSchema,
  createLinkRequestSchema,
  createTaskRequestSchema,
  customAnalyticsQuerySchema,
  enrollCadenceRequestSchema,
  hybridSearchRequestSchema,
  logAgentRunSchema,
  priceQuotePreviewSchema,
  queueAgentProposalRequestSchema,
  releaseAgentLeaseSchema,
  simulateActionRequestSchema,
} from '@archwayai/crm-contracts';
import type {
  McpPromptDefinition,
  McpResourceDefinition,
  McpToolDefinition,
} from '../runtime-types.js';
import { MCP_TOOL_ZOD_SCHEMAS, zodToMcpInputSchema } from '../schema.js';

export const CORE_MCP_TOOLS: McpToolDefinition[] = [
  // =========================================================================
  // READ-ONLY INTELLIGENCE & CONTEXT TOOLS
  // =========================================================================
  {
    name: 'crm_query_records',
    description: 'Query standard or custom CRM objects using a validated crm-kernel Filter AST (zero raw SQL). Supports keyset cursor pagination (pass prior nextCursor as cursor) and compact=true or fields=[...] to minimize context tokens.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_query_records),
  },
  {
    name: 'crm_get_record',
    description: 'Fetch a single CRM record by ID, transparently resolving merge redirects.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_record),
  },
  {
    name: 'crm_get_record_history',
    description: 'Fetch unlimited per-property field change history and Action Ledger receipts for a record.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_record_history),
  },
  {
    name: 'crm_score_dedupe',
    description: 'Deterministically score whether two CRM contacts/companies are duplicates.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_score_dedupe),
  },
  {
    name: 'crm_get_today_briefing',
    description: 'Fetch the calm Today action briefing: open pipeline totals, pending quote decisions, rotting deals, open tasks, upcoming bookings, and recent agent/flow awareness.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_today_briefing),
  },
  {
    name: 'crm_get_pipeline_board',
    description: 'Fetch a pipeline board with stages, Stage-Gate Blueprint specs, rotting SLAs, integer-cents raw/weighted totals, and open deals.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_pipeline_board),
  },
  {
    name: 'crm_get_360_context',
    description: 'Fetch full 360 context for any Company, Person, Deal, or custom object: record, links, buying committee, related records, quotes, activities, tasks, history, and relationship score.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_360_context),
  },
  {
    name: 'crm_compile_nl_filter',
    description: 'Deterministically compile a natural-language query into a validated crm-kernel Filter AST, sort spec, and removable filter chips.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_compile_nl_filter),
  },
  {
    name: 'crm_get_meeting_brief',
    description: 'Assemble a pre-meeting brief combining CRM 360 context, open tasks, rotting alerts, and Archway Estate signals (Commerce, Subscriptions, Helpdesk).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_meeting_brief),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_forecast),
  },
  {
    name: 'crm_list_deal_memories',
    description: 'Fetch institutional deal and account memories (objections, concessions, competitors, commitments, stakeholder preferences, enrichments).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_deal_memories),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_playbooks),
  },
  {
    name: 'crm_list_agent_runs',
    description: 'Read shared cross-bot run traces and handoffs (filterable by agent_slug, handoff_to_agent, or record_id) so multiple bots coordinate cleanly.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_agent_runs),
  },
  {
    name: 'crm_list_catalog_and_calendars',
    description: 'Fetch org CPQ products, price books, FX rates, and active calendar working-hours rules in one read-only call.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_catalog_and_calendars),
  },
  {
    name: 'crm_list_integrations',
    description: 'Inspect Google Workspace and Microsoft 365 OAuth provider readiness, Archway Connect broker status, sealed vault bindings, rep mailboxes (signed BCC ingestion addresses redacted for agent principals), and connected calendars without exposing any credentials.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_integrations),
  },
  {
    name: 'crm_sync_mailbox',
    description: 'Trigger an on-demand Lane 1 privacy-tier sync for a connected Gmail or Microsoft 365 rep mailbox via the sealed OAuth token broker and classify inbound buyer replies.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_sync_mailbox),
  },
  {
    name: 'crm_list_saved_views',
    description: 'List named team Directory views (filters, sort specs, and visible column layouts) for standard or custom CRM objects.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_saved_views),
  },
  {
    name: 'crm_scan_duplicates',
    description: 'Scan active companies or people using the Rust crm-kernel fuzzy deduplication scorer to identify candidate duplicate pairs before proposing governed merges.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_scan_duplicates),
  },
  {
    name: 'crm_list_inbox_threads',
    description: 'Read unified inbound and outbound team email threads grouped by CRM deal, person, or company.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_inbox_threads),
  },
  {
    name: 'crm_get_revenue_report',
    description: 'Fetch an executive revenue analytics bundle combining pipeline totals, stage conversion funnel, quarterly commit forecast, rep quota attainment, and multi-touch channel attribution.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_revenue_report),
  },
  {
    name: 'crm_manage_email_templates',
    description: 'List, create/update, delete, or deterministically render reusable {{variable}} email templates for follow-ups, quote sends, and renewals.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_email_templates),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_rbac_policies),
  },
  {
    name: 'crm_list_playbook_rules',
    description: 'Inspect declarative When -> If Filter AST -> Do Action automation rules and saved custom report widgets configured in the workspace.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_playbook_rules),
  },
  {
    name: 'crm_get_estate_signals',
    description: 'Fetch live Archway Estate revenue graph signals (Commerce GMV, Subscription MRR & churn risk, open Helpdesk P1 tickets with automatic upsell guard, and Campaign touches) for any deal, company, or person.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_estate_signals),
  },
  {
    name: 'crm_manage_deal_room',
    description: 'Manage Buyer Deal Room 2.0 Mutual Action Plan milestones, seller Q&A comments, and sequential multi-signer chains.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_deal_room),
  },
  {
    name: 'crm_run_deal_desk_autopilot',
    description: 'Execute a closed-loop Deal Desk Autopilot recipe (pricing_objection or stale_deal_rescue) respecting policy discount ceilings, buyer opt-out compliance, and /today human approval gates.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_run_deal_desk_autopilot),
  },
  {
    name: 'crm_ingest_provider_transcript',
    description: 'Normalize a Granola, Fireflies, Zoom, Google Meet, or Recall.ai call transcript, extract verbatim-cited MEDDPICC fields and risk flags, store deal memories, and queue Stage-Gate auto-fill proposals into /today.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_ingest_provider_transcript),
  },

  // =========================================================================
  // LOW/STANDARD-RISK AUDITED WRITE, COORDINATION & INBOX TOOLS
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_list_entry),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_documents),
  },
  {
    name: 'crm_create_record',
    description: 'Create a single Contact (person), Company (company), Deal (deal), or Custom Object record with crm-kernel validation and immutable audit trail.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_create_record),
  },
  {
    name: 'crm_update_record',
    description: 'Update fields on a Contact, Company, Deal, or Custom Object with immutable field diff logging. Use crm_advance_deal_stage for approval-gated stage moves.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_update_record),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_create_quote),
  },
  {
    name: 'crm_mint_portal_link',
    description: 'Mint, list, or revoke HMAC-signed Public Portal tokens for Website Lead Forms (/apply/ with SaaS demo, agency brief, or contact presets + iframe/CORS embeds), Quote Rooms (/q/), or Meeting Schedulers (/book/).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_mint_portal_link),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_enrich_record),
  },
  {
    name: 'crm_list_notifications',
    description: 'List rep notifications (@mentions, buyer Deal Room Q&A, quote signatures, transcript review cards) with unread_count.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_notifications),
  },
  {
    name: 'crm_manage_sequence_templates',
    description: 'List, create/update, or delete reusable multi-step sequence templates (1 to 10 steps with {{first_name}} and {{company_name}} variables) and live reply-rate metrics.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_sequence_templates),
  },
  {
    name: 'crm_get_transcript_webhook_config',
    description: 'Fetch per-org direct public HMAC call transcript webhook URLs across Granola, Fireflies, Zoom, Google Meet, and Recall.ai (raw HMAC secrets are redacted for non-admin agents).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_transcript_webhook_config),
  },
  {
    name: 'crm_manage_cadence_run',
    description: 'Pause, resume, or cancel an enrolled rep cadence run with strict state-machine enforcement.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_cadence_run),
  },
  {
    name: 'crm_get_worker_status',
    description: 'Inspect the latest durable worker heartbeat (last tick timestamp, shadow mode, cadences sent, mailboxes polled, webhooks delivered, rotting deals escalated, snoozed threads reopened, auto-capture suggestions discovered) and registered workflow specs.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_worker_status),
  },
  {
    name: 'crm_ask_revenue_agent',
    description: 'Ask a grounded natural-language question across live CRM deals, contacts, companies, quotes, inbox threads, tasks, cadences, and forecast. Returns verified citations with canonical record links and structured proposed actions.',
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_ask_revenue_agent),
  },
  {
    name: 'crm_list_capture_suggestions',
    description: 'List zero-entry auto-captured contact and company suggestions discovered from synced emails, calendar events, bookings, and call transcripts.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_capture_suggestions),
  },
  {
    name: 'crm_scan_auto_capture',
    description: 'Scan recent synced email, calendar, booking, and transcript activity to discover uncaptured external contacts and companies without polluting existing records.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_scan_auto_capture),
  },
  {
    name: 'crm_resolve_capture_suggestion',
    description: 'Accept (creating or enriching the linked company and contact atomically) or dismiss a pending auto-capture suggestion, or batch-accept high-confidence suggestions.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_resolve_capture_suggestion),
  },
  {
    name: 'crm_update_inbox_thread_state',
    description: 'Assign, snooze, close, reopen, tag, or reprioritize a shared CRM inbox thread.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_update_inbox_thread_state),
  },
  {
    name: 'crm_add_inbox_thread_note',
    description: 'Add a private internal team note with optional @mentions to a shared CRM inbox thread (never sent to external buyers).',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_add_inbox_thread_note),
  },
  {
    name: 'crm_draft_inbox_copilot_reply',
    description: 'Generate a grounded buyer reply draft for a shared inbox thread using thread messages, private team notes (never leaked verbatim), and linked CRM deal context.',
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_draft_inbox_copilot_reply),
  },
  {
    name: 'crm_list_filesystem',
    description: 'List Knowledge and Skills Markdown files across workspace, user, and built-in system scopes (or search paired archway-kb via archway.kb.v1).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_list_filesystem),
  },
  {
    name: 'crm_read_filesystem',
    description: 'Read a Knowledge or Skills Markdown file by virtual path (e.g. skills/system/meddicc-qualification.md or knowledge/workspace/icp.md).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_read_filesystem),
  },
  {
    name: 'crm_put_filesystem',
    description: 'Create or update a Knowledge or Skills file in standalone mode, or submit a kb_propose_update draft when paired with archway-kb.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_put_filesystem),
  },
  {
    name: 'crm_manage_user_memory',
    description: 'List, add, or forget private per-user cross-chat agent preferences and corrections isolated to the calling actor.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_user_memory),
  },
  {
    name: 'crm_get_workspace_policy',
    description: 'Inspect the three-channel workspace governance policy matrix (in_app, agents, api) and personal agent autonomy settings.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_get_workspace_policy),
  },
  {
    name: 'crm_restore_deleted_record',
    description: 'List soft-deleted CRM records in Deleted Items or restore an archived record back to active state under deletion policy checks.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_restore_deleted_record),
  },
  {
    name: 'crm_manage_capture_policy',
    description: 'Inspect or update mailbox auto-capture mode (off, on_reply, on_outbound, always) and exclusion categories, or list and restore quarantined activities.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_capture_policy),
  },
  {
    name: 'crm_invoke_mcp_connector',
    description: 'List registered outbound MCP client connectors, discover tools on an external or Estate MCP endpoint, or invoke a connector tool under SSRF and Action Ledger guards.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_invoke_mcp_connector),
  },
  {
    name: 'crm_manage_rules_and_formulas',
    description: 'List cross-record validation rules and computed formula fields, or evaluate them against a live CRM record.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_manage_rules_and_formulas),
  },
  {
    name: 'crm_generate_meeting_prep',
    description: 'Generate an autonomous CRM-first Meeting Prep brief combining attendee warmth, deal risks, active Knowledge/Skills context, and prior rep corrections.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_generate_meeting_prep),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_issue_quote),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_advance_deal_stage),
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
    inputSchema: zodToMcpInputSchema(MCP_TOOL_ZOD_SCHEMAS.crm_propose_merge),
  },
];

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
