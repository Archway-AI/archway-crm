-- Run with psql -X against the isolated recovery target. Catalog checks only.
\set ON_ERROR_STOP on
DO $verify$
DECLARE
  app oid;
  backup oid;
  failures text[] := '{}';
  t record;
  table_count integer := 0;
  invalid_policy boolean := false;
  invalid_app boolean := false;
  invalid_backup boolean := false;
  invalid_append boolean := false;
BEGIN
  SET LOCAL search_path = pg_catalog;
  SELECT oid INTO app FROM pg_roles
    WHERE rolname::text = coalesce(nullif(current_setting('crm.app_role', true), ''), 'crm_app');
  SELECT oid INTO backup FROM pg_roles
    WHERE rolname::text = coalesce(nullif(current_setting('crm.backup_role', true), ''), 'crm_backup');
  IF app IS NULL OR backup IS NULL OR app = backup THEN
    RAISE EXCEPTION 'CRM_RESTORE_NOT_READY: missing or indistinct roles';
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE oid IN (app, backup) AND
      (NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication
       OR rolbypassrls <> (oid = backup) OR NOT has_database_privilege(oid, current_database(), 'CONNECT')
       OR NOT has_schema_privilege(oid, 'public', 'USAGE') OR has_schema_privilege(oid, 'public', 'CREATE')))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member IN (app, backup)) THEN
    failures := failures || ARRAY['role attributes or memberships'];
  END IF;
  IF has_database_privilege(app, current_database(), 'TEMP') THEN
    failures := failures || ARRAY['application TEMP'];
  END IF;

  FOR t IN SELECT oid, relname, relowner, relrowsecurity, relforcerowsecurity FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p') AND starts_with(relname, 'crm_')
  LOOP
    IF t.relname = 'crm_schema_migrations' THEN
      IF t.relowner IN (app, backup)
         OR has_any_column_privilege(app, t.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
         OR has_table_privilege(app, t.oid, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN')
         OR NOT has_table_privilege(backup, t.oid, 'SELECT')
         OR has_any_column_privilege(backup, t.oid, 'INSERT, UPDATE, REFERENCES')
         OR has_table_privilege(backup, t.oid, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN') THEN
        failures := failures || ARRAY['migration ledger grants'];
      END IF;
      CONTINUE;
    END IF;
    table_count := table_count + 1;
    IF NOT t.relrowsecurity OR NOT t.relforcerowsecurity
       OR (SELECT count(*) FROM pg_policy WHERE polrelid = t.oid) <> 1
       OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = t.oid AND polname = 'tenant_isolation'
         AND polcmd = '*' AND polpermissive AND polroles = ARRAY[0::oid]
         AND pg_get_expr(polqual, polrelid) = '(org_id = ( SELECT public.archway_org_id() AS archway_org_id))'
         AND pg_get_expr(polwithcheck, polrelid) = pg_get_expr(polqual, polrelid)) THEN
      invalid_policy := true;
    END IF;
    IF t.relowner = backup OR NOT has_table_privilege(backup, t.oid, 'SELECT')
       OR has_any_column_privilege(backup, t.oid, 'INSERT, UPDATE, REFERENCES')
       OR has_table_privilege(backup, t.oid, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN') THEN
      invalid_backup := true;
    END IF;
    IF t.relowner = app OR NOT has_table_privilege(app, t.oid, 'SELECT')
       OR has_table_privilege(app, t.oid, 'TRUNCATE, TRIGGER, MAINTAIN')
       OR has_any_column_privilege(app, t.oid, 'REFERENCES') THEN
      invalid_app := true;
    END IF;
    IF t.relname IN ('crm_audit_events', 'crm_config_revisions') THEN
      IF NOT has_table_privilege(app, t.oid, 'INSERT') OR has_any_column_privilege(app, t.oid, 'UPDATE')
         OR has_table_privilege(app, t.oid, 'DELETE') THEN
        invalid_append := true;
      END IF;
    ELSIF t.relname = 'crm_cadence_dispatch_claims' THEN
      IF has_table_privilege(app, t.oid, 'INSERT, UPDATE, DELETE')
         OR (SELECT count(*) FROM pg_attribute WHERE attrelid = t.oid AND attnum > 0 AND NOT attisdropped
             AND attname IN ('org_id','run_id','step_index','transport','claimed_at','receipt_id','acknowledged_at')) <> 7
         OR EXISTS (SELECT FROM pg_attribute WHERE attrelid = t.oid AND attnum > 0 AND NOT attisdropped AND (
           has_column_privilege(app, t.oid, attnum, 'INSERT') <> (attname IN ('org_id','run_id','step_index','transport'))
           OR has_column_privilege(app, t.oid, attnum, 'UPDATE') <> (attname IN ('receipt_id','acknowledged_at')))) THEN
        failures := failures || ARRAY['dispatch claim grants'];
      END IF;
    ELSIF t.relname IN (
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
    ) THEN
      IF NOT has_table_privilege(app, t.oid, 'INSERT') OR NOT has_table_privilege(app, t.oid, 'UPDATE')
         OR has_table_privilege(app, t.oid, 'DELETE') THEN
        invalid_app := true;
      END IF;
    ELSIF NOT has_table_privilege(app, t.oid, 'INSERT') OR NOT has_table_privilege(app, t.oid, 'UPDATE')
       OR NOT has_table_privilege(app, t.oid, 'DELETE') THEN
      invalid_app := true;
    END IF;
  END LOOP;
  -- Migration 0043 has 112 CRM tables. Check the sensitive relations by name too.
  IF table_count < 112 OR EXISTS (
    SELECT FROM unnest(ARRAY['crm_people','crm_companies','crm_deals','crm_audit_events',
      'crm_config_revisions','crm_cadence_dispatch_claims','crm_connections_outbox',
      'crm_local_users','crm_local_warrants','crm_rest_idempotency_keys','crm_buyer_effect_outbox',
      'crm_agent_mutation_budgets','crm_outbound_mail_intents','crm_mailbox_daily_sends',
      'crm_email_suppressions','crm_contact_email_identities','crm_import_manifests',
      'crm_import_manifest_rows','crm_import_manifest_chunks','crm_migration_jobs',
      'crm_migration_job_chunks','crm_migration_job_items','crm_migration_source_identities',
      'crm_mailbox_backfill_jobs','crm_mailbox_reply_probes','crm_record_merge_snapshots',
      'crm_subscriptions','crm_subscription_revisions']) AS expected(name)
    WHERE NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace
      AND relname = expected.name AND relkind IN ('r','p'))) THEN
    failures := failures || ARRAY['incomplete CRM schema'];
  END IF;
  IF invalid_append THEN failures := failures || ARRAY['append-only grants']; END IF;
  IF invalid_policy THEN failures := failures || ARRAY['forced tenant policies']; END IF;
  IF invalid_app THEN failures := failures || ARRAY['application grants']; END IF;
  IF invalid_backup THEN failures := failures || ARRAY['backup grants']; END IF;

  IF EXISTS (SELECT FROM pg_proc p,
      LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
      WHERE p.pronamespace = 'public'::regnamespace AND starts_with(p.proname, 'crm_')
        AND p.prosecdef AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') THEN
    failures := failures || ARRAY['PUBLIC EXECUTE on security definers'];
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE oid IN (
       to_regprocedure('public.crm_discover_active_orgs(integer)'),
       to_regprocedure('public.crm_connections_due_orgs(text)'),
       to_regprocedure('public.crm_buyer_effect_due_orgs(integer)'),
       to_regprocedure('public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])'))
       AND prosecdef AND has_function_privilege(app, oid, 'EXECUTE')
       AND NOT has_function_privilege(backup, oid, 'EXECUTE')) <> 4 THEN
    failures := failures || ARRAY['worker function grants'];
  END IF;

  -- FORCE RLS otherwise returns an empty scheduler queue or blocks GIN index scans even when EXECUTE works.
  IF EXISTS (
    SELECT FROM (VALUES
      ('public.crm_discover_active_orgs(integer)', 'public.crm_config_revisions'),
      ('public.crm_discover_active_orgs(integer)', 'public.crm_deals'),
      ('public.crm_discover_active_orgs(integer)', 'public.crm_mailboxes'),
      ('public.crm_discover_active_orgs(integer)', 'public.crm_cadence_runs'),
      ('public.crm_connections_due_orgs(text)', 'public.crm_connections_outbox'),
      ('public.crm_buyer_effect_due_orgs(integer)', 'public.crm_buyer_effect_outbox'),
      ('public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])', 'public.crm_deals'),
      ('public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])', 'public.crm_companies'),
      ('public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])', 'public.crm_people'),
      ('public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])', 'public.crm_activities'),
      ('public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])', 'public.crm_quotes'),
      ('public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])', 'public.crm_account_memories')
    ) AS dependency(signature, source_table)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(dependency.signature)
    LEFT JOIN pg_roles r ON r.oid = p.proowner
    WHERE r.oid IS NULL OR r.oid IN (app, backup) OR NOT (r.rolsuper OR r.rolbypassrls)
       OR NOT has_schema_privilege(r.oid, 'public', 'USAGE')
       OR has_table_privilege(r.oid, to_regclass(dependency.source_table), 'SELECT') IS NOT TRUE
  ) THEN
    failures := failures || ARRAY['worker function ownership'];
  END IF;
  IF EXISTS (SELECT FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND starts_with(proname, 'crm_')
    AND (prosecdef OR oid IN (to_regprocedure('public.crm_reject_immutable_change()'),
                              to_regprocedure('public.crm_validate_deal_pipeline_stage()'),
                              to_regprocedure('public.crm_cosine_similarity(real[],real[])')))
    AND NOT coalesce(proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog, pg_temp']) THEN
    failures := failures || ARRAY['function search path'];
  END IF;
  IF has_function_privilege(app, to_regprocedure('public.archway_org_id()'), 'EXECUTE') IS NOT TRUE
     OR has_function_privilege('public', to_regprocedure('public.archway_org_id()'), 'EXECUTE') IS NOT FALSE THEN
    failures := failures || ARRAY['tenant helper grant'];
  END IF;
  IF has_function_privilege(app, to_regprocedure('public.crm_cosine_similarity(real[],real[])'), 'EXECUTE') IS NOT TRUE THEN
    failures := failures || ARRAY['similarity function grant'];
  END IF;
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_cadence_runs')
    AND attname = 'scheduler_polled_at' AND atttypid = 'timestamptz'::regtype AND NOT attisdropped) THEN
    failures := failures || ARRAY['scheduler column'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_pipeline_snapshots')
    AND attname = 'superseded_at' AND atttypid = 'timestamptz'::regtype
    AND NOT attisdropped AND NOT attnotnull AND NOT atthasdef AND attgenerated = '') THEN
    failures := failures || ARRAY['snapshot recapture column'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_activities')
    AND attname = 'helpdesk_ticket_json' AND atttypid = 'jsonb'::regtype
    AND NOT attisdropped AND NOT attnotnull AND NOT atthasdef AND attgenerated = '') THEN
    failures := failures || ARRAY['Helpdesk ticket metadata column'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = to_regclass('public.crm_bookings')
    AND conname = 'crm_bookings_no_overlapping_confirmed_slots' AND contype = 'x') THEN
    failures := failures || ARRAY['booking exclusion constraint'];
  END IF;

  IF (SELECT count(*) FROM pg_attribute WHERE attrelid = to_regclass('public.crm_quotes')
    AND NOT attisdropped
    AND ((attname = 'delivery_status' AND atttypid = 'text'::regtype AND attnotnull)
      OR (attname = 'delivery_attempts_json' AND atttypid = 'jsonb'::regtype AND attnotnull)
      OR (attname = 'buyer_room_url' AND atttypid = 'text'::regtype AND NOT attnotnull))) <> 3 THEN
    failures := failures || ARRAY['quote delivery columns'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = to_regclass('public.crm_rest_idempotency_keys')
    AND conname = 'crm_rest_idempotency_keys_state_check'
    AND pg_get_constraintdef(oid) LIKE '%receipt_uncertain%') THEN
    failures := failures || ARRAY['idempotency receipt_uncertain state'];
  END IF;

  IF (SELECT count(*) FROM pg_attribute WHERE attrelid = to_regclass('public.crm_mailbox_sync_events')
    AND NOT attisdropped
    AND ((attname = 'provider_thread_id' AND atttypid = 'text'::regtype AND NOT attnotnull)
      OR (attname = 'rfc_message_id' AND atttypid = 'text'::regtype AND NOT attnotnull)
      OR (attname = 'in_reply_to' AND atttypid = 'text'::regtype AND NOT attnotnull)
      OR (attname = 'subject_metadata' AND atttypid = 'text'::regtype AND NOT attnotnull))) <> 4 THEN
    failures := failures || ARRAY['mailbox sync threading columns'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass('public.crm_deals')
    AND tgname = 'crm_deals_validate_pipeline_stage' AND NOT tgisinternal AND tgenabled = 'O') THEN
    failures := failures || ARRAY['deal stage integrity trigger'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = to_regclass('public.crm_agent_proposals')
    AND conname = 'crm_agent_proposals_kind_check'
    AND pg_get_constraintdef(oid) LIKE '%cadence_send%') THEN
    failures := failures || ARRAY['cadence_send proposal kind constraint'];
  END IF;

  IF to_regclass('public.crm_agent_proposals_pending_cadence_step_uidx') IS NULL THEN
    failures := failures || ARRAY['pending cadence_send proposal unique index'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_cadence_runs')
    AND attname = 'origin_actor_type' AND atttypid = 'text'::regtype AND attnotnull AND NOT attisdropped) THEN
    failures := failures || ARRAY['cadence origin_actor_type column'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_quotes')
      AND attname = 'rest_idempotency_key' AND atttypid = 'text'::regtype AND NOT attisdropped)
     OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_bookings')
      AND attname = 'rest_idempotency_key' AND atttypid = 'text'::regtype AND NOT attisdropped)
     OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_import_manifests')
      AND attname = 'rest_idempotency_key' AND atttypid = 'text'::regtype AND NOT attisdropped) THEN
    failures := failures || ARRAY['rest_idempotency_key linkage columns'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_deals')
    AND attname = 'won_at' AND atttypid = 'timestamptz'::regtype AND NOT attisdropped) THEN
    failures := failures || ARRAY['deal won_at column'];
  END IF;

  IF to_regclass('public.crm_deals_org_won_at_idx') IS NULL THEN
    failures := failures || ARRAY['deal won_at partial index'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = to_regclass('public.crm_quotes')
    AND conname = 'crm_quotes_delivery_status_check'
    AND pg_get_constraintdef(oid) LIKE '%delivery_uncertain%') THEN
    failures := failures || ARRAY['quote delivery_uncertain constraint'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_quotes')
    AND attname = 'pricing_metadata_json' AND atttypid = 'jsonb'::regtype AND attnotnull AND NOT attisdropped) THEN
    failures := failures || ARRAY['quote pricing_metadata_json column'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = to_regclass('public.crm_agent_proposals')
    AND conname = 'crm_agent_proposals_kind_check'
    AND pg_get_constraintdef(oid) LIKE '%create_task%'
    AND pg_get_constraintdef(oid) LIKE '%log_note%') THEN
    failures := failures || ARRAY['agent proposal create_task/log_note kind constraint'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = to_regclass('public.crm_agent_proposals')
    AND conname = 'crm_agent_proposals_status_check'
    AND pg_get_constraintdef(oid) LIKE '%executing%'
    AND pg_get_constraintdef(oid) LIKE '%failed%'
    AND pg_get_constraintdef(oid) LIKE '%delivery_uncertain%') THEN
    failures := failures || ARRAY['agent proposal lifecycle status constraint'];
  END IF;

  IF to_regclass('public.crm_agent_proposals_ask_action_uidx') IS NULL THEN
    failures := failures || ARRAY['agent proposal ask action idempotency unique index'];
  END IF;

  IF to_regclass('public.crm_deals_pipeline_agg_cover_idx') IS NULL
     OR to_regclass('public.crm_fi_val_text_trgm_idx') IS NULL THEN
    failures := failures || ARRAY['scale covering indexes'];
  END IF;

  IF to_regclass('public.crm_activities_org_vendor_ext_uidx') IS NULL
     OR to_regclass('public.crm_mailbox_backfill_active_uidx') IS NULL
     OR to_regclass('public.crm_sub_revisions_source_quote_uidx') IS NULL THEN
    failures := failures || ARRAY['wave 12 unique indexes'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = to_regclass('public.crm_relationship_scores')
    AND conname = 'crm_relationship_scores_object_slug_check'
    AND pg_get_constraintdef(oid) LIKE '%deal%') THEN
    failures := failures || ARRAY['relationship score deal object constraint'];
  END IF;

  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.crm_lists')
    AND attname = 'attributes_schema_json' AND atttypid = 'jsonb'::regtype AND attnotnull AND NOT attisdropped) THEN
    failures := failures || ARRAY['list attributes schema column'];
  END IF;

  IF (SELECT count(*) FROM pg_attribute WHERE attrelid = to_regclass('public.crm_tasks')
    AND NOT attisdropped
    AND ((attname = 'description' AND atttypid = 'text'::regtype AND NOT attnotnull)
      OR (attname = 'occurred_at' AND atttypid = 'timestamptz'::regtype AND NOT attnotnull))) <> 2 THEN
    failures := failures || ARRAY['task historical columns'];
  END IF;

  IF cardinality(failures) > 0 THEN
    RAISE EXCEPTION 'CRM_RESTORE_NOT_READY: %', array_to_string(failures, ', ');
  END IF;
END
$verify$;
SELECT 'CRM_RESTORE_READY' AS privilege_check;
