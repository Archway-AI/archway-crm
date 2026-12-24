-- Archway CRM v2.3.0: workspace knowledge and skills, user memories, governance and capture policies,
-- excluded activities, outbound MCP connectors, validation rules, formula fields, and meeting preps
-- Enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

-- User files are stored under <root>/user/<owner>/, so two people can use the same file name.
CREATE TABLE IF NOT EXISTS public.crm_workspace_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  root text NOT NULL CHECK (root IN ('knowledge', 'skills')),
  scope text NOT NULL CHECK (scope IN ('workspace', 'user', 'system')),
  owner_actor_id text,
  path text NOT NULL,
  title text NOT NULL,
  tldr text,
  content_markdown text NOT NULL,
  frontmatter_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  etag text NOT NULL,
  size_bytes int NOT NULL DEFAULT 0,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, path)
);

CREATE TABLE IF NOT EXISTS public.crm_user_agent_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  actor_id text NOT NULL,
  kind text NOT NULL DEFAULT 'preference' CHECK (kind IN ('preference', 'follow_up', 'correction', 'context')),
  content text NOT NULL,
  source_session_id uuid,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_user_agent_memories_actor_idx
  ON public.crm_user_agent_memories (org_id, actor_id, created_at DESC)
  WHERE active;

-- Holds the org's governance policy and, under a key per person, each user's agent settings.
CREATE TABLE IF NOT EXISTS public.crm_workspace_policies (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  policy_key text NOT NULL,
  policy_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, policy_key)
);

CREATE TABLE IF NOT EXISTS public.crm_capture_policies (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  mailbox_key text NOT NULL,
  capture_mode text NOT NULL DEFAULT 'on_outbound' CHECK (capture_mode IN ('off', 'on_reply', 'on_outbound', 'always')),
  exclusion_categories_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, mailbox_key)
);

CREATE TABLE IF NOT EXISTS public.crm_excluded_activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  source_kind text NOT NULL CHECK (source_kind IN ('email', 'calendar', 'booking', 'transcript')),
  category_slug text NOT NULL,
  category_name text NOT NULL,
  subject text NOT NULL,
  sender_email text,
  snippet text,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'quarantined' CHECK (status IN ('quarantined', 'restored')),
  restored_by text,
  restored_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_excluded_activities_status_idx
  ON public.crm_excluded_activities (org_id, status, created_at DESC);

-- Mailbox sweeps revisit the same messages, so a source item is excluded once and stays restored once restored.
CREATE UNIQUE INDEX IF NOT EXISTS crm_excluded_activities_source_uidx
  ON public.crm_excluded_activities (org_id, source_kind, (payload_json ->> 'source_ref'))
  WHERE payload_json ->> 'source_ref' IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.crm_mcp_connectors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9_-]{2,64}$'),
  name text NOT NULL,
  endpoint_url text NOT NULL,
  transport text NOT NULL DEFAULT 'streamable_http' CHECK (transport IN ('streamable_http', 'archway_estate')),
  auth_mode text NOT NULL DEFAULT 'none' CHECK (auth_mode IN ('none', 'sealed_vault_ref', 'connect_binding_ref', 'estate_oidc')),
  credential_ref text,
  allow_in_playbooks boolean NOT NULL DEFAULT false,
  allow_writes boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'error')),
  discovered_tools_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_discovered_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_validation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9_-]{2,64}$'),
  name text NOT NULL,
  description text,
  enabled boolean NOT NULL DEFAULT true,
  conditions_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  requirements_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, object_slug, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_formula_fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9_]{2,64}$'),
  label text NOT NULL,
  description text,
  output_type text NOT NULL DEFAULT 'number' CHECK (output_type IN ('number', 'currency', 'text', 'boolean')),
  expression text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, object_slug, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_meeting_preps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  booking_id uuid,
  object_slug text NOT NULL,
  record_id uuid NOT NULL,
  title text NOT NULL,
  brief_markdown text NOT NULL,
  attendees_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  talking_points_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  risk_flags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  kb_sources_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  user_corrections_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  generated_by text NOT NULL DEFAULT 'deterministic',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_meeting_preps_record_idx
  ON public.crm_meeting_preps (org_id, object_slug, record_id, created_at DESC);

-- One prep per booking, so regenerating it updates the same row and keeps the user's corrections.
CREATE UNIQUE INDEX IF NOT EXISTS crm_meeting_preps_booking_uidx
  ON public.crm_meeting_preps (org_id, booking_id)
  WHERE booking_id IS NOT NULL;

ALTER TABLE public.crm_playbook_runs ADD COLUMN IF NOT EXISTS completed_steps_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.crm_playbook_runs ADD COLUMN IF NOT EXISTS held_reason text;
ALTER TABLE public.crm_playbook_runs ADD COLUMN IF NOT EXISTS resume_from_step int NOT NULL DEFAULT 0;
ALTER TABLE public.crm_playbook_runs
  DROP CONSTRAINT IF EXISTS crm_playbook_runs_status_check,
  ADD CONSTRAINT crm_playbook_runs_status_check
    CHECK (status IN ('queued', 'running', 'held', 'completed', 'failed', 'skipped', 'dismissed'));

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY[
    'crm_workspace_files',
    'crm_user_agent_memories',
    'crm_workspace_policies',
    'crm_capture_policies',
    'crm_excluded_activities',
    'crm_mcp_connectors',
    'crm_validation_rules',
    'crm_formula_fields',
    'crm_meeting_preps'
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
      'CREATE POLICY tenant_isolation ON public.%I USING (org_id = NULLIF(btrim(current_setting(''app.org_id'', true)), '''')) WITH CHECK (org_id = NULLIF(btrim(current_setting(''app.org_id'', true)), ''''))',
      table_name
    );
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', table_name);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO crm_app', table_name);
    END IF;
  END LOOP;
END $$;
