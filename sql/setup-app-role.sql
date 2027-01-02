DO $$
DECLARE
  app_role text := COALESCE(NULLIF(current_setting('crm.app_role', true), ''), 'crm_app');
  app_password text := NULLIF(current_setting('crm.app_password', true), '');
  table_name text;
  seq_name text;
  role_record record;
  append_only_tables text[] := ARRAY[
    'crm_audit_events',
    'crm_config_revisions'
  ];
  no_delete_tables text[] := ARRAY[
    'crm_outbound_mail_intents',
    'crm_mailbox_daily_sends',
    'crm_email_suppressions',
    'crm_import_manifest_chunks',
    'crm_migration_jobs',
    'crm_migration_job_chunks',
    'crm_migration_job_items',
    'crm_mailbox_backfill_jobs',
    'crm_mailbox_reply_probes',
    'crm_record_merge_snapshots',
    'crm_subscriptions',
    'crm_subscription_revisions'
  ];
  known_tables text[] := ARRAY[
    'crm_object_definitions',
    'crm_field_definitions',
    'crm_relation_definitions',
    'crm_pipelines',
    'crm_pipeline_stages',
    'crm_views',
    'crm_teams',
    'crm_team_members',
    'crm_companies',
    'crm_people',
    'crm_deals',
    'crm_deal_line_items',
    'crm_quotes',
    'crm_quote_line_items',
    'crm_lists',
    'crm_list_entries',
    'crm_custom_records',
    'crm_field_index',
    'crm_field_unique',
    'crm_record_links',
    'crm_record_redirects',
    'crm_activities',
    'crm_tasks',
    'crm_mailboxes',
    'crm_mailbox_sync_events',
    'crm_portal_tokens',
    'crm_bookings',
    'crm_cadence_runs',
    'crm_cadence_dispatch_claims',
    'crm_pipeline_snapshots',
    'crm_org_quotas',
    'crm_agent_proposals',
    'crm_webhook_subscriptions',
    'crm_webhook_deliveries',
    'crm_connections_outbox',
    'crm_agent_principals',
    'crm_rep_quotas',
    'crm_deal_attribution_touches',
    'crm_products',
    'crm_price_books',
    'crm_fx_rates',
    'crm_account_memories',
    'crm_calendar_connections',
    'crm_deal_documents',
    'crm_playbook_runs',
    'crm_bulk_jobs',
    'crm_agent_leases',
    'crm_agent_runs',
    'crm_oauth_sealed_bindings',
    'crm_oauth_states',
    'crm_email_templates',
    'crm_document_blobs',
    'crm_role_policies',
    'crm_playbook_rules',
    'crm_report_widgets',
    'crm_deal_room_milestones',
    'crm_deal_room_comments',
    'crm_quote_signers',
    'crm_agent_eval_runs',
    'crm_notifications',
    'crm_sequence_templates',
    'crm_worker_heartbeats',
    'crm_agent_ask_sessions',
    'crm_capture_suggestions',
    'crm_inbox_thread_states',
    'crm_inbox_thread_notes',
    'crm_workspace_files',
    'crm_user_agent_memories',
    'crm_workspace_policies',
    'crm_capture_policies',
    'crm_excluded_activities',
    'crm_mcp_connectors',
    'crm_validation_rules',
    'crm_formula_fields',
    'crm_meeting_preps',
    'crm_agent_ask_threads',
    'crm_field_backfill_jobs',
    'crm_semantic_embeddings',
    'crm_slack_connections',
    'crm_slack_deliveries',
    'crm_enrichment_policies',
    'crm_relationship_scores',
    'crm_record_layouts',
    'crm_report_dashboards',
    'crm_email_tracking_events',
    'crm_territory_rules',
    'crm_sso_providers',
    'crm_scim_tokens',
    'crm_scim_users',
    'crm_local_users',
    'crm_local_warrants',
    'crm_rest_idempotency_keys',
    'crm_buyer_effect_outbox',
    'crm_agent_mutation_budgets',
    'crm_outbound_mail_intents',
    'crm_mailbox_daily_sends',
    'crm_email_suppressions',
    'crm_contact_email_identities',
    'crm_import_manifests',
    'crm_import_manifest_rows',
    'crm_import_manifest_chunks',
    'crm_migration_jobs',
    'crm_migration_job_chunks',
    'crm_migration_job_items',
    'crm_migration_source_identities',
    'crm_mailbox_backfill_jobs',
    'crm_mailbox_reply_probes',
    'crm_record_merge_snapshots',
    'crm_subscriptions',
    'crm_subscription_revisions',
    'crm_audit_events',
    'crm_config_revisions'
  ];
BEGIN
  IF app_password IS NULL OR length(app_password) < 16 THEN
    RAISE EXCEPTION 'crm.app_password must contain at least 16 characters';
  END IF;

  SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
    INTO role_record
    FROM pg_catalog.pg_roles
    WHERE rolname = app_role;

  IF FOUND THEN
    IF role_record.rolsuper OR role_record.rolbypassrls OR role_record.rolcreatedb OR role_record.rolcreaterole OR role_record.rolreplication THEN
      RAISE EXCEPTION 'existing application role % has privileged attributes', app_role;
    END IF;
    EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', app_role, app_password);
  ELSE
    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', app_role, app_password);
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.member
    WHERE r.rolname = app_role
  ) THEN
    RAISE EXCEPTION 'application role % must not inherit or assume other roles', app_role;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE n.nspname = 'public'
      AND r.rolname = app_role
      AND c.relkind IN ('r', 'p')
      AND (c.relname LIKE 'crm\_%' ESCAPE '\' OR c.relname = ANY (known_tables))
  ) THEN
    RAISE EXCEPTION 'application role % must not own CRM tables', app_role;
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), app_role);
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC, %I', current_database(), app_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', app_role);

  IF has_database_privilege('public', current_database(), 'TEMP')
     OR has_database_privilege(app_role, current_database(), 'TEMP') THEN
    RAISE EXCEPTION 'application role % or PUBLIC still holds TEMPORARY privilege on database %', app_role, current_database();
  END IF;

  -- Dynamically grant least-privilege access across all existing tenant public.crm_* tables
  -- (and any explicitly listed known_tables that exist), excluding admin-only migration ledger
  -- tables, so setup-app-role.sql is idempotent both before and after migrations.
  FOR table_name IN
    SELECT DISTINCT c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND (c.relname LIKE 'crm\_%' ESCAPE '\' OR c.relname = ANY (known_tables))
      AND c.relname <> 'crm_schema_migrations'
    ORDER BY c.relname
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, %I', table_name, app_role);
    IF table_name = 'crm_cadence_dispatch_claims' THEN
      EXECUTE format('GRANT SELECT, INSERT (org_id, run_id, step_index, transport), UPDATE (receipt_id, acknowledged_at) ON TABLE public.%I TO %I', table_name, app_role);
    ELSIF table_name = ANY (append_only_tables) THEN
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO %I', table_name, app_role);
    ELSIF table_name = ANY (no_delete_tables) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO %I', table_name, app_role);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I', table_name, app_role);
    END IF;
  END LOOP;

  -- Never grant runtime DML or read privileges on the migration ledger.
  IF to_regclass('public.crm_schema_migrations') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE public.crm_schema_migrations FROM PUBLIC, %I', app_role);
  END IF;

  IF to_regprocedure('public.archway_org_id()') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.archway_org_id() FROM PUBLIC';
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.archway_org_id() TO %I', app_role);
  END IF;
  IF to_regprocedure('public.crm_discover_active_orgs(integer)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.crm_discover_active_orgs(integer) FROM PUBLIC';
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.crm_discover_active_orgs(integer) TO %I', app_role);
  END IF;
  IF to_regprocedure('public.crm_connections_due_orgs(text)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.crm_connections_due_orgs(text) FROM PUBLIC';
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.crm_connections_due_orgs(text) TO %I', app_role);
  END IF;
  IF to_regprocedure('public.crm_buyer_effect_due_orgs(integer)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.crm_buyer_effect_due_orgs(integer) FROM PUBLIC';
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.crm_buyer_effect_due_orgs(integer) TO %I', app_role);
  END IF;
  IF to_regprocedure('public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[]) FROM PUBLIC';
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[]) TO %I', app_role);
  END IF;
  IF to_regprocedure('public.crm_reject_immutable_change()') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.crm_reject_immutable_change() FROM PUBLIC';
    EXECUTE format('REVOKE ALL ON FUNCTION public.crm_reject_immutable_change() FROM %I', app_role);
  END IF;
  IF to_regprocedure('public.crm_validate_deal_pipeline_stage()') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.crm_validate_deal_pipeline_stage() FROM PUBLIC';
    EXECUTE format('REVOKE ALL ON FUNCTION public.crm_validate_deal_pipeline_stage() FROM %I', app_role);
  END IF;
  IF to_regprocedure('public.crm_cosine_similarity(real[],real[])') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.crm_cosine_similarity(real[], real[]) FROM PUBLIC';
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.crm_cosine_similarity(real[], real[]) TO %I', app_role);
  END IF;

  -- Revoke PUBLIC access on crm_* sequences and grant USAGE, SELECT across all public sequences.
  FOR seq_name IN
    SELECT c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'S'
      AND c.relname LIKE 'crm\_%' ESCAPE '\'
    ORDER BY c.relname
  LOOP
    EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM PUBLIC, %I', seq_name, app_role);
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO %I', seq_name, app_role);
  END LOOP;

  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', app_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', app_role);
END $$;
