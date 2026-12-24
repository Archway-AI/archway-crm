-- Archway CRM v2.4.0: Multi-turn Ask & Act threads, AI field backfill jobs, dense semantic embeddings,
-- native Slack connector, enrichment policies, relationship intelligence, custom record layouts,
-- multi-dashboard reporting, email engagement tracking, territory rules, SSO providers, and SCIM 2.0.
-- Enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

CREATE TABLE IF NOT EXISTS public.crm_agent_ask_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  actor_id text NOT NULL,
  title text NOT NULL,
  route_context text,
  record_object_slug text,
  record_id uuid,
  turn_count int NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_agent_ask_threads_actor_idx
  ON public.crm_agent_ask_threads (org_id, actor_id, last_message_at DESC);

ALTER TABLE public.crm_agent_ask_sessions ADD COLUMN IF NOT EXISTS thread_id uuid;
ALTER TABLE public.crm_agent_ask_sessions ADD COLUMN IF NOT EXISTS turn_index int NOT NULL DEFAULT 0;
ALTER TABLE public.crm_agent_ask_sessions ADD COLUMN IF NOT EXISTS tool_calls_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.crm_agent_ask_sessions ADD COLUMN IF NOT EXISTS artifacts_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.crm_agent_ask_sessions ADD COLUMN IF NOT EXISTS schema_proposals_json jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS crm_agent_ask_sessions_thread_idx
  ON public.crm_agent_ask_sessions (org_id, thread_id, turn_index ASC, created_at ASC)
  WHERE thread_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.crm_field_backfill_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL CHECK (object_slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  field_slug text NOT NULL CHECK (field_slug ~ '^[a-z][a-z0-9_]{0,62}$'),
  prompt text NOT NULL,
  filter_ast_json jsonb,
  mode text NOT NULL DEFAULT 'propose' CHECK (mode IN ('propose', 'apply')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  total_records int NOT NULL DEFAULT 0,
  processed_records int NOT NULL DEFAULT 0,
  proposed_count int NOT NULL DEFAULT 0,
  applied_count int NOT NULL DEFAULT 0,
  proposals_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_message text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_field_backfill_jobs_recent_idx
  ON public.crm_field_backfill_jobs (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_semantic_embeddings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  source_kind text NOT NULL CHECK (source_kind IN ('company', 'person', 'deal', 'activity', 'transcript', 'email', 'note', 'memory', 'document', 'deal_room_comment', 'workspace_file')),
  source_id text NOT NULL,
  object_slug text NOT NULL,
  record_id uuid,
  chunk_index int NOT NULL DEFAULT 0 CHECK (chunk_index >= 0),
  content_sha256 text NOT NULL,
  content_preview text NOT NULL,
  embedding_model text NOT NULL DEFAULT 'deterministic-hash-v2',
  dimensions int NOT NULL CHECK (dimensions BETWEEN 16 AND 3072),
  embedding real[] NOT NULL,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_kind, source_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS crm_semantic_embeddings_record_idx
  ON public.crm_semantic_embeddings (org_id, object_slug, record_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS crm_semantic_embeddings_kind_idx
  ON public.crm_semantic_embeddings (org_id, source_kind, updated_at DESC);

CREATE OR REPLACE FUNCTION public.crm_cosine_similarity(a real[], b real[])
RETURNS double precision
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN array_length(a, 1) IS NULL OR array_length(b, 1) IS NULL OR array_length(a, 1) <> array_length(b, 1)
      THEN 0.0::double precision
    ELSE COALESCE((
      SELECT
        CASE
          WHEN sqrt(sum((x::double precision) * (x::double precision))) * sqrt(sum((y::double precision) * (y::double precision))) = 0
            THEN 0.0::double precision
          ELSE sum((x::double precision) * (y::double precision)) /
               (sqrt(sum((x::double precision) * (x::double precision))) * sqrt(sum((y::double precision) * (y::double precision))))
        END
      FROM unnest(a, b) AS t(x, y)
    ), 0.0::double precision)
  END
$$;

CREATE TABLE IF NOT EXISTS public.crm_slack_connections (
  org_id text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  workspace_name text NOT NULL DEFAULT 'Workspace Slack',
  team_id text,
  bot_credential_ref text,
  signing_secret_ref text,
  webhook_url_ref text,
  default_channel_id text,
  meeting_prep_channel_id text,
  approvals_channel_id text,
  deal_alerts_channel_id text,
  lead_minutes_before_meeting int NOT NULL DEFAULT 30 CHECK (lead_minutes_before_meeting BETWEEN 5 AND 240),
  enabled boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.crm_slack_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  event_kind text NOT NULL CHECK (event_kind IN ('meeting_prep', 'approval_card', 'deal_alert', 'digest', 'test', 'interaction_callback')),
  channel_id text NOT NULL,
  message_ts text,
  dedupe_key text,
  related_object_slug text,
  related_record_id uuid,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('queued', 'sent', 'simulated', 'failed', 'acked')),
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_slack_deliveries_recent_idx
  ON public.crm_slack_deliveries (org_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS crm_slack_deliveries_dedupe_uidx
  ON public.crm_slack_deliveries (org_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.crm_enrichment_policies (
  org_id text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  auto_enrich_on_create boolean NOT NULL DEFAULT true,
  auto_enrich_on_capture boolean NOT NULL DEFAULT true,
  refresh_after_days int NOT NULL DEFAULT 30 CHECK (refresh_after_days BETWEEN 1 AND 365),
  provider_order_json jsonb NOT NULL DEFAULT '["live_domain","deterministic"]'::jsonb,
  providers_config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.crm_relationship_scores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL CHECK (object_slug IN ('company', 'person')),
  record_id uuid NOT NULL,
  score int NOT NULL CHECK (score BETWEEN 0 AND 100),
  tier text NOT NULL CHECK (tier IN ('very_strong', 'strong', 'warm', 'weak', 'cold')),
  emails_sent int NOT NULL DEFAULT 0,
  emails_received int NOT NULL DEFAULT 0,
  meetings_count int NOT NULL DEFAULT 0,
  calls_count int NOT NULL DEFAULT 0,
  median_reply_hours double precision,
  last_interaction_at timestamptz,
  strongest_actor_id text,
  strongest_actor_score int NOT NULL DEFAULT 0,
  team_connections_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  trend text NOT NULL DEFAULT 'steady' CHECK (trend IN ('rising', 'steady', 'cooling')),
  computed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, object_slug, record_id)
);

CREATE INDEX IF NOT EXISTS crm_relationship_scores_rank_idx
  ON public.crm_relationship_scores (org_id, object_slug, score DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_record_layouts (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL CHECK (object_slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  layout_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, object_slug)
);

ALTER TABLE public.crm_views ADD COLUMN IF NOT EXISTS columns_config_json jsonb;

CREATE TABLE IF NOT EXISTS public.crm_report_dashboards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_-]{1,62}$'),
  name text NOT NULL,
  description text,
  digest_schedule text NOT NULL DEFAULT 'off' CHECK (digest_schedule IN ('off', 'daily', 'weekly')),
  digest_channel text NOT NULL DEFAULT 'slack' CHECK (digest_channel IN ('slack', 'email', 'webhook')),
  digest_target text,
  last_digest_at timestamptz,
  display_order int NOT NULL DEFAULT 0,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS crm_report_dashboards_order_idx
  ON public.crm_report_dashboards (org_id, display_order, slug);

ALTER TABLE public.crm_report_widgets ADD COLUMN IF NOT EXISTS dashboard_slug text NOT NULL DEFAULT 'overview';
ALTER TABLE public.crm_report_widgets ADD COLUMN IF NOT EXISTS time_bucket text CHECK (time_bucket IS NULL OR time_bucket IN ('day', 'week', 'month', 'quarter'));
ALTER TABLE public.crm_report_widgets ADD COLUMN IF NOT EXISTS time_field text;
ALTER TABLE public.crm_report_widgets ADD COLUMN IF NOT EXISTS join_object text;
ALTER TABLE public.crm_report_widgets ADD COLUMN IF NOT EXISTS join_field text;
ALTER TABLE public.crm_report_widgets
  DROP CONSTRAINT IF EXISTS crm_report_widgets_widget_type_check,
  ADD CONSTRAINT crm_report_widgets_widget_type_check
    CHECK (widget_type IN ('kpi', 'bar', 'stacked_bar', 'line', 'area', 'funnel', 'table', 'pivot'));
ALTER TABLE public.crm_report_widgets
  DROP CONSTRAINT IF EXISTS crm_report_widgets_metric_check,
  ADD CONSTRAINT crm_report_widgets_metric_check
    CHECK (metric IN ('count', 'sum_amount_cents', 'avg_amount_cents', 'sum_arr_cents', 'win_rate'));

CREATE TABLE IF NOT EXISTS public.crm_email_tracking_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  message_ref text NOT NULL,
  cadence_run_id uuid,
  template_slug text,
  variant_key text NOT NULL DEFAULT 'A' CHECK (variant_key IN ('A', 'B')),
  object_slug text,
  record_id uuid,
  recipient_email text,
  event_type text NOT NULL CHECK (event_type IN ('sent', 'open', 'click', 'reply', 'bounce', 'unsubscribe')),
  target_url text,
  user_agent text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_email_tracking_events_template_idx
  ON public.crm_email_tracking_events (org_id, template_slug, variant_key, event_type, occurred_at DESC);

CREATE INDEX IF NOT EXISTS crm_email_tracking_events_msg_idx
  ON public.crm_email_tracking_events (org_id, message_ref, event_type, occurred_at DESC);

ALTER TABLE public.crm_mailboxes ADD COLUMN IF NOT EXISTS daily_send_limit int NOT NULL DEFAULT 200 CHECK (daily_send_limit BETWEEN 1 AND 5000);
ALTER TABLE public.crm_mailboxes ADD COLUMN IF NOT EXISTS hourly_send_limit int NOT NULL DEFAULT 40 CHECK (hourly_send_limit BETWEEN 1 AND 1000);
ALTER TABLE public.crm_mailboxes ADD COLUMN IF NOT EXISTS tracking_opens_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.crm_mailboxes ADD COLUMN IF NOT EXISTS tracking_clicks_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE public.crm_cadence_runs ADD COLUMN IF NOT EXISTS variant_key text NOT NULL DEFAULT 'A' CHECK (variant_key IN ('A', 'B'));
ALTER TABLE public.crm_sequence_templates ADD COLUMN IF NOT EXISTS ab_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE public.crm_teams ADD COLUMN IF NOT EXISTS parent_team_id uuid;
ALTER TABLE public.crm_teams ADD COLUMN IF NOT EXISTS manager_actor_id text;
ALTER TABLE public.crm_teams ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE public.crm_team_members ADD COLUMN IF NOT EXISTS member_role text NOT NULL DEFAULT 'member' CHECK (member_role IN ('member', 'lead', 'manager'));

CREATE TABLE IF NOT EXISTS public.crm_territory_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_-]{1,62}$'),
  name text NOT NULL,
  priority int NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 10000),
  enabled boolean NOT NULL DEFAULT true,
  object_slug text NOT NULL DEFAULT 'company' CHECK (object_slug IN ('company', 'person', 'deal')),
  conditions_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  assign_team_id uuid,
  assign_owner_id text,
  round_robin_actors_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  round_robin_cursor int NOT NULL DEFAULT 0,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS crm_territory_rules_priority_idx
  ON public.crm_territory_rules (org_id, object_slug, enabled, priority ASC, slug ASC);

CREATE TABLE IF NOT EXISTS public.crm_sso_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_-]{1,62}$'),
  protocol text NOT NULL CHECK (protocol IN ('saml', 'oidc')),
  display_name text NOT NULL,
  issuer_url text NOT NULL,
  sso_url text NOT NULL,
  client_id text,
  client_credential_ref text,
  certificate_fingerprint_sha256 text,
  domains_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_role text NOT NULL DEFAULT 'rep' CHECK (default_role IN ('admin', 'manager', 'rep', 'read_only')),
  jit_provisioning boolean NOT NULL DEFAULT true,
  enabled boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_scim_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  label text NOT NULL,
  token_prefix text NOT NULL,
  token_sha256 text NOT NULL,
  scopes_json jsonb NOT NULL DEFAULT '["users:write","groups:write"]'::jsonb,
  active boolean NOT NULL DEFAULT true,
  last_used_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, token_sha256)
);

CREATE TABLE IF NOT EXISTS public.crm_scim_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  external_id text,
  user_name text NOT NULL,
  email text NOT NULL,
  display_name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  role text NOT NULL DEFAULT 'rep' CHECK (role IN ('admin', 'manager', 'rep', 'read_only')),
  team_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  raw_scim_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_name)
);

CREATE INDEX IF NOT EXISTS crm_scim_users_active_idx
  ON public.crm_scim_users (org_id, active, user_name);

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY[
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
    'crm_scim_users'
  ];
BEGIN
  FOREACH table_name IN ARRAY new_tables LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies
      WHERE schemaname = 'public' AND tablename = table_name AND policyname <> 'tenant_isolation'
    ) THEN
      RAISE EXCEPTION 'unexpected RLS policy on %; refusing unsafe bootstrap', table_name;
    END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (org_id = (SELECT NULLIF(btrim(current_setting(''app.org_id'', true)), ''''))) WITH CHECK (org_id = (SELECT NULLIF(btrim(current_setting(''app.org_id'', true)), '''')))',
      table_name
    );
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', table_name);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO crm_app', table_name);
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.crm_cosine_similarity(real[], real[]) TO crm_app';
  END IF;
END $$;
