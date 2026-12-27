-- Archway CRM: catalog descriptions (COMMENT ON TABLE) for all tenant tables.
-- Purely additive and idempotent; safe to re-apply on existing databases.

-- 1. Metadata catalog & governance definitions
COMMENT ON TABLE public.crm_object_definitions IS 'Workspace standard and custom object definitions (zero runtime DDL; O(1) pg_catalog footprint).';
COMMENT ON TABLE public.crm_field_definitions IS 'Typed field definitions, PII classifications, uniqueness/index flags, and formula metadata per object.';
COMMENT ON TABLE public.crm_relation_definitions IS 'Typed object-to-object relation definitions with cardinality and role enums.';
COMMENT ON TABLE public.crm_pipelines IS 'Deal pipeline definitions per workspace, including default pipeline selection.';
COMMENT ON TABLE public.crm_pipeline_stages IS 'Ordered deal stages within a pipeline with win probability, category, rotting threshold, and stage gates.';
COMMENT ON TABLE public.crm_views IS 'Saved table, kanban, and calendar views with filter ASTs, sort specs, column config, and visibility.';

-- 2. Sub-org teams & territories
COMMENT ON TABLE public.crm_teams IS 'Sub-organization sales teams with hierarchy, manager assignment, and territory filter ASTs.';
COMMENT ON TABLE public.crm_team_members IS 'Membership and role mapping between workspace users and crm_teams.';
COMMENT ON TABLE public.crm_territory_rules IS 'Priority-ordered lead and account routing rules supporting team, owner, and round-robin assignment.';

-- 3. First-class B2B core objects
COMMENT ON TABLE public.crm_companies IS 'First-class B2B company records with normalized domain uniqueness, hierarchy, ARR, and cross-estate refs.';
COMMENT ON TABLE public.crm_people IS 'First-class contact records with normalized email uniqueness, company link, consent state, and relationship score.';
COMMENT ON TABLE public.crm_deals IS 'Pipeline opportunities with amount, forecast category, stage timestamps, company/person links, and custom fields.';
COMMENT ON TABLE public.crm_deal_line_items IS 'Product line items attached to a deal with quantity, unit price, discount, and billing interval.';
COMMENT ON TABLE public.crm_quotes IS 'Versioned CPQ quotes for a deal with approval/signature lifecycle, payment status, and Action Ledger receipts.';
COMMENT ON TABLE public.crm_quote_line_items IS 'Priced line items belonging to a versioned quote.';
COMMENT ON TABLE public.crm_lists IS 'Named static and curated record lists targeting a CRM object slug.';
COMMENT ON TABLE public.crm_list_entries IS 'Record memberships inside a crm_lists list with per-entry custom attribute values.';

-- 4. Custom objects, typed side-index, uniqueness, graph links & redirects
COMMENT ON TABLE public.crm_custom_records IS 'Zero-DDL custom object records stored as JSONB payloads backed by crm_field_index and crm_field_unique.';
COMMENT ON TABLE public.crm_field_index IS 'Typed side-index materializing indexed custom fields into partial B-tree columns for fast filtering and sorting.';
COMMENT ON TABLE public.crm_field_unique IS 'Normalized uniqueness enforcement table for custom object fields marked is_unique.';
COMMENT ON TABLE public.crm_record_links IS 'Directed many-to-many graph edges connecting any two standard or custom CRM records.';
COMMENT ON TABLE public.crm_record_redirects IS 'Post-merge redirect tombstones mapping merged record IDs to their surviving canonical record ID.';

-- 5. Activities, tasks, mailboxes, portals, bookings & cadences
COMMENT ON TABLE public.crm_activities IS 'Timeline events (emails, meetings, calls, notes, stage changes, buyer Q&A, receipts) attached to CRM records.';
COMMENT ON TABLE public.crm_tasks IS 'Follow-up tasks optionally linked to a CRM record or cadence run.';
COMMENT ON TABLE public.crm_mailboxes IS 'Connected rep mailboxes storing only credential binding refs, privacy tiers, send caps, and sync cursors.';
COMMENT ON TABLE public.crm_mailbox_sync_events IS 'Deduplicated inbound and outbound mailbox sync ledger used for activity ingestion and daily send-cap accounting.';
COMMENT ON TABLE public.crm_portal_tokens IS 'Hashed signed tokens backing public buyer quote rooms, lead forms, and booking links.';
COMMENT ON TABLE public.crm_bookings IS 'Confirmed, rescheduled, or cancelled calendar bookings created via rep scheduling portals.';
COMMENT ON TABLE public.crm_cadence_runs IS 'Durable 1:1 outreach cadence executions with automatic stop-on-reply, consent, and deal-close semantics.';
COMMENT ON TABLE public.crm_sequence_templates IS 'Reusable multi-step outreach sequence templates with optional A/B variant configuration.';
COMMENT ON TABLE public.crm_email_templates IS 'Reusable email templates with merge variable declarations per workspace.';
COMMENT ON TABLE public.crm_email_tracking_events IS 'Sent, open, click, reply, bounce, and unsubscribe engagement events for outreach emails and A/B variants.';
COMMENT ON TABLE public.crm_calendar_connections IS 'Two-way rep calendar integrations storing credential refs, working hours, and meeting link templates.';

-- 6. Deal rooms, CPQ catalog, reporting & snapshots
COMMENT ON TABLE public.crm_products IS 'Workspace CPQ product catalog with SKUs, billing intervals, default pricing, and volume tiers.';
COMMENT ON TABLE public.crm_price_books IS 'Named currency price books and default discount schedules for quoting.';
COMMENT ON TABLE public.crm_fx_rates IS 'Multi-currency foreign-exchange conversion rates stored in integer micros (1,000,000 = 1.0).';
COMMENT ON TABLE public.crm_deal_documents IS 'Deal-room document metadata (MSA, W-9, SOC 2, proposals, order forms) and buyer portal sharing flags.';
COMMENT ON TABLE public.crm_document_blobs IS 'Tenant-isolated binary document payloads (up to 5 MiB) with SHA-256 integrity hashes for deal rooms.';
COMMENT ON TABLE public.crm_deal_room_milestones IS 'Mutual Action Plan milestones tracked collaboratively between buyer and seller inside a deal room.';
COMMENT ON TABLE public.crm_deal_room_comments IS 'Buyer and seller Q&A comments posted inside a deal room and optionally tied to a quote.';
COMMENT ON TABLE public.crm_quote_signers IS 'Multi-signer e-signature workflow participants, ordering, PO numbers, and signature status per quote.';
COMMENT ON TABLE public.crm_pipeline_snapshots IS 'Daily point-in-time deal pipeline snapshots for historical trend and slippage analytics.';
COMMENT ON TABLE public.crm_rep_quotas IS 'Quarterly rep and team revenue quotas plus manager forecast commit overrides.';
COMMENT ON TABLE public.crm_deal_attribution_touches IS 'Multi-touch marketing and channel attribution records weighted in basis points per deal.';
COMMENT ON TABLE public.crm_report_dashboards IS 'Named multi-widget analytics dashboards with optional scheduled digest delivery settings.';
COMMENT ON TABLE public.crm_report_widgets IS 'Declarative KPI, chart, funnel, table, and pivot report widgets assigned to dashboards.';
COMMENT ON TABLE public.crm_record_layouts IS 'Per-object workspace UI record detail layout configurations.';

-- 7. Agent platform, governance, playbooks & intelligence
COMMENT ON TABLE public.crm_agent_principals IS 'Scoped AI agent principals with hashed keys, autonomy rungs, mutation rate caps, and kill-switch state.';
COMMENT ON TABLE public.crm_agent_proposals IS 'Human-in-the-loop agent proposals (replies, quote revisions, stage moves, opt-outs) gated by Action Ledger warrants.';
COMMENT ON TABLE public.crm_agent_leases IS 'Short-lived exclusive record leases preventing concurrent bots from conflicting on the same CRM record.';
COMMENT ON TABLE public.crm_agent_runs IS 'Shared cross-agent execution, tool-call, proposal, eval, and handoff log.';
COMMENT ON TABLE public.crm_agent_eval_runs IS 'Golden-dataset agent evaluation runs measuring accuracy, opt-out compliance, and stage-gate adherence.';
COMMENT ON TABLE public.crm_agent_ask_threads IS 'Multi-turn Ask & Act conversation threads scoped per actor and optional CRM record context.';
COMMENT ON TABLE public.crm_agent_ask_sessions IS 'Individual Ask & Act Q&A turns with citations, tool calls, artifacts, and proposed/executed actions.';
COMMENT ON TABLE public.crm_account_memories IS 'Institutional account and deal memories (objections, concessions, competitors, commitments, enrichments).';
COMMENT ON TABLE public.crm_user_agent_memories IS 'Per-actor user preferences, corrections, and follow-up context remembered by CRM assistants.';
COMMENT ON TABLE public.crm_workspace_files IS 'Workspace and per-user Markdown knowledge and skills files indexed for agent grounding.';
COMMENT ON TABLE public.crm_semantic_embeddings IS 'Dense chunk embeddings over records, activities, transcripts, and workspace files for cosine similarity search.';
COMMENT ON TABLE public.crm_field_backfill_jobs IS 'AI-assisted batch field backfill jobs operating in propose or apply mode across filtered records.';
COMMENT ON TABLE public.crm_meeting_preps IS 'Generated pre-meeting briefs per booking or record retaining user corrections across regenerations.';
COMMENT ON TABLE public.crm_capture_suggestions IS 'Deduplicated auto-captured contact and company creation or enrichment suggestions awaiting review.';
COMMENT ON TABLE public.crm_capture_policies IS 'Per-mailbox auto-capture mode and exclusion category configuration.';
COMMENT ON TABLE public.crm_excluded_activities IS 'Quarantined email, calendar, booking, and transcript items excluded from CRM capture with restore tracking.';
COMMENT ON TABLE public.crm_enrichment_policies IS 'Workspace contact/company enrichment cadence and provider priority configuration.';
COMMENT ON TABLE public.crm_relationship_scores IS 'Computed company and contact relationship strength scores, response metrics, and trends.';
COMMENT ON TABLE public.crm_inbox_thread_states IS 'Shared inbox triage state (open, snoozed, closed), assignment, priority, and tags per thread.';
COMMENT ON TABLE public.crm_inbox_thread_notes IS 'Internal team collaboration notes and @mentions attached to shared inbox threads.';
COMMENT ON TABLE public.crm_notifications IS 'In-app user alerts for buyer replies, deal-room questions, quote signatures, bookings, and mentions.';
COMMENT ON TABLE public.crm_playbook_rules IS 'Declarative event-driven automation rules with filters and ordered action definitions.';
COMMENT ON TABLE public.crm_playbook_runs IS 'Idempotent execution history and resumable step progress for event-driven playbook rules.';
COMMENT ON TABLE public.crm_validation_rules IS 'Custom record validation rules enforced on create and update transitions per object.';
COMMENT ON TABLE public.crm_formula_fields IS 'Declarative computed formula field expressions evaluated per object.';

-- 8. Security, integrations, quotas, bulk jobs & immutable audit logs
COMMENT ON TABLE public.crm_role_policies IS 'Custom RBAC policy definitions mapping workspace actors to base roles and granular permission rules.';
COMMENT ON TABLE public.crm_workspace_policies IS 'Keyed workspace governance and per-user agent policy documents.';
COMMENT ON TABLE public.crm_org_quotas IS 'Per-organization record, mailbox, bulk-job, and API rate-limit quotas.';
COMMENT ON TABLE public.crm_bulk_jobs IS 'Asynchronous bulk CSV/JSON ingest and export jobs with Temporal workflow links and R2 artifact keys.';
COMMENT ON TABLE public.crm_worker_heartbeats IS 'Most-recent background worker tick health and counters per organization.';
COMMENT ON TABLE public.crm_webhook_subscriptions IS 'Outbound signed webhook endpoints with event filters, retry ceilings, and hashed signing keys.';
COMMENT ON TABLE public.crm_webhook_deliveries IS 'Outbound webhook delivery queue and dead-letter ledger with exponential retry scheduling.';
COMMENT ON TABLE public.crm_oauth_sealed_bindings IS 'AES-256-GCM sealed OAuth 2.0 provider tokens bound via AAD to org, ref, provider, and account email.';
COMMENT ON TABLE public.crm_oauth_states IS 'Short-lived hashed OAuth state tokens and sealed PKCE verifiers for in-flight authorization flows.';
COMMENT ON TABLE public.crm_mcp_connectors IS 'Outbound MCP server connectors storing only credential refs, write gates, and discovered tool catalogs.';
COMMENT ON TABLE public.crm_slack_connections IS 'Per-workspace Slack integration configuration storing credential refs and notification channel routing.';
COMMENT ON TABLE public.crm_slack_deliveries IS 'Deduplicated outbound Slack notification and interactive callback delivery ledger.';
COMMENT ON TABLE public.crm_sso_providers IS 'Workspace SAML and OIDC identity provider configurations with credential refs and JIT role defaults.';
COMMENT ON TABLE public.crm_scim_tokens IS 'Hashed SCIM 2.0 bearer tokens for automated user and group provisioning.';
COMMENT ON TABLE public.crm_scim_users IS 'SCIM-provisioned user directory records, role assignments, and team memberships.';
COMMENT ON TABLE public.crm_audit_events IS 'Append-only immutable audit log of CRM record mutations protected by triggers and revoked UPDATE/DELETE grants.';
COMMENT ON TABLE public.crm_config_revisions IS 'Append-only immutable history of applied archway.crm.config.v1 configuration-as-code snapshots.';
