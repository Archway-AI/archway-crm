DO $$
DECLARE
  app_role text := COALESCE(NULLIF(current_setting('crm.app_role', true), ''), 'crm_app');
  app_password text := NULLIF(current_setting('crm.app_password', true), '');
  table_name text;
  role_record record;
  all_tables text[] := ARRAY[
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
    'crm_pipeline_snapshots',
    'crm_org_quotas',
    'crm_agent_proposals',
    'crm_webhook_subscriptions',
    'crm_webhook_deliveries',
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
    WHERE n.nspname = 'public' AND r.rolname = app_role AND c.relname = ANY (all_tables)
  ) THEN
    RAISE EXCEPTION 'application role % must not own CRM tables', app_role;
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), app_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', app_role);

  FOREACH table_name IN ARRAY all_tables LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, %I', table_name, app_role);
    IF table_name IN ('crm_audit_events', 'crm_config_revisions') THEN
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO %I', table_name, app_role);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I', table_name, app_role);
    END IF;
  END LOOP;
END $$;
