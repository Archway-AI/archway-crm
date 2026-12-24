-- Archway CRM: agent principals are default-deny. allowed_tools_json holds exact tool names only.
-- Every deploy replays all migrations, so this does nothing once the constraint exists.
DO $migration$
DECLARE
  name_pattern constant text := '^[A-Za-z][A-Za-z0-9_.:-]{0,127}$';
  -- The MCP tool catalog when wildcard grants were removed. Stored wildcards expand against it.
  catalog constant text[] := ARRAY[
    'crm_query_records',
    'crm_get_record',
    'crm_get_record_history',
    'crm_score_dedupe',
    'crm_get_today_briefing',
    'crm_get_pipeline_board',
    'crm_get_360_context',
    'crm_compile_nl_filter',
    'crm_get_meeting_brief',
    'crm_hybrid_search',
    'crm_simulate_action',
    'crm_get_forecast',
    'crm_list_deal_memories',
    'crm_price_quote_preview',
    'crm_list_playbooks',
    'crm_list_agent_runs',
    'crm_list_catalog_and_calendars',
    'crm_list_integrations',
    'crm_sync_mailbox',
    'crm_list_saved_views',
    'crm_scan_duplicates',
    'crm_list_inbox_threads',
    'crm_get_revenue_report',
    'crm_manage_email_templates',
    'crm_run_custom_analytics',
    'crm_list_rbac_policies',
    'crm_list_playbook_rules',
    'crm_get_estate_signals',
    'crm_manage_deal_room',
    'crm_run_deal_desk_autopilot',
    'crm_ingest_provider_transcript',
    'crm_claim_record',
    'crm_release_record',
    'crm_log_handoff',
    'crm_manage_list_entry',
    'crm_enroll_cadence',
    'crm_manage_documents',
    'crm_create_record',
    'crm_update_record',
    'crm_queue_proposal',
    'crm_composite',
    'crm_create_task',
    'crm_log_activity',
    'crm_create_link',
    'crm_create_quote',
    'crm_mint_portal_link',
    'crm_classify_reply_intent',
    'crm_add_deal_memory',
    'crm_enrich_record',
    'crm_list_notifications',
    'crm_manage_sequence_templates',
    'crm_get_transcript_webhook_config',
    'crm_manage_cadence_run',
    'crm_get_worker_status',
    'crm_ask_revenue_agent',
    'crm_list_capture_suggestions',
    'crm_scan_auto_capture',
    'crm_resolve_capture_suggestion',
    'crm_update_inbox_thread_state',
    'crm_add_inbox_thread_note',
    'crm_draft_inbox_copilot_reply',
    'crm_list_filesystem',
    'crm_read_filesystem',
    'crm_put_filesystem',
    'crm_manage_user_memory',
    'crm_get_workspace_policy',
    'crm_restore_deleted_record',
    'crm_manage_capture_policy',
    'crm_invoke_mcp_connector',
    'crm_manage_rules_and_formulas',
    'crm_generate_meeting_prep',
    'crm_issue_quote',
    'crm_advance_deal_stage',
    'crm_propose_merge',
    'crm_ask_v2',
    'crm_list_ask_threads',
    'crm_apply_schema_field',
    'crm_run_field_backfill',
    'crm_apply_field_backfill',
    'crm_search_semantic',
    'crm_reindex_embeddings',
    'crm_send_slack_notification',
    'crm_send_meeting_prep_slack',
    'crm_manage_enrichment_policy',
    'crm_enrich_batch',
    'crm_get_relationships',
    'crm_recompute_relationships',
    'crm_clip_upsert',
    'crm_manage_territories',
    'crm_manage_teams_sso_scim',
    'crm_list_pipelines',
    'crm_manage_pipeline',
    'crm_manage_pipeline_stages',
    'crm_transfer_deal_pipeline'
  ];
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'crm_agent_principals_allowed_tools_check'
      AND conrelid = 'public.crm_agent_principals'::regclass
  ) THEN
    RETURN;
  END IF;

  -- FORCE RLS binds the table owner too, and a migration has no app.org_id, so the backfill would
  -- touch no rows. Lift FORCE for this transaction only; these statements lock the tables until commit.
  ALTER TABLE public.crm_agent_principals NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.crm_audit_events NO FORCE ROW LEVEL SECURITY;

  -- A trailing * becomes the tools it matched as a prefix, and an exact name of a tool stays. A name of
  -- no tool granted nothing, so it is dropped: beside a wildcard it could push the row past the limit.
  -- Values that are not a flat list of names end with no tools, although old code read some as "all".
  WITH legacy AS (
    SELECT id, allowed_tools_json AS stored,
           CASE WHEN jsonb_typeof(allowed_tools_json) = 'array' THEN allowed_tools_json ELSE '[]'::jsonb END AS entries
    FROM public.crm_agent_principals
    WHERE jsonb_typeof(allowed_tools_json) <> 'array'
       OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(allowed_tools_json) = 'array' THEN allowed_tools_json ELSE '[]'::jsonb END
         ) AS e(value)
         WHERE jsonb_typeof(e.value) <> 'string' OR (e.value #>> '{}') !~ name_pattern
       )
  ), rewritten AS (
    UPDATE public.crm_agent_principals AS p
    SET allowed_tools_json = (
          SELECT COALESCE(jsonb_agg(granted.tool ORDER BY granted.tool), '[]'::jsonb)
          FROM (
            SELECT c.tool
            FROM jsonb_array_elements(legacy.entries) AS e(value)
            JOIN unnest(catalog) AS c(tool)
              ON right(e.value #>> '{}', 1) = '*' AND starts_with(c.tool, left(e.value #>> '{}', -1))
            WHERE jsonb_typeof(e.value) = 'string'
            UNION
            SELECT e.value #>> '{}'
            FROM jsonb_array_elements(legacy.entries) AS e(value)
            WHERE jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') = ANY (catalog)
          ) AS granted
        ),
        updated_at = now()
    FROM legacy
    WHERE p.id = legacy.id
    RETURNING p.id, p.org_id, legacy.stored, p.allowed_tools_json AS granted
  )
  INSERT INTO public.crm_audit_events
    (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
  SELECT org_id, 'agent_principal', id, 'update', 'cli', 'sync', 'migration:default_deny_agent_principals',
         jsonb_build_object('allowed_tools', jsonb_build_object('from', stored, 'to', granted))
  FROM rewritten;

  ALTER TABLE public.crm_agent_principals FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.crm_audit_events FORCE ROW LEVEL SECURITY;

  ALTER TABLE public.crm_agent_principals ALTER COLUMN allowed_tools_json SET DEFAULT '[]'::jsonb;

  -- jsonpath is strict so that a nested array is an entry of the wrong type, not unwrapped.
  ALTER TABLE public.crm_agent_principals
    ADD CONSTRAINT crm_agent_principals_allowed_tools_check CHECK (
      CASE WHEN jsonb_typeof(allowed_tools_json) = 'array' THEN
        jsonb_array_length(allowed_tools_json) <= 128
        AND NOT jsonb_path_exists(
          allowed_tools_json,
          'strict $[*] ? (@.type() != "string" || !(@ like_regex "^[A-Za-z][A-Za-z0-9_.:-]{0,127}$"))'
        )
      ELSE false END
    );
END $migration$;
