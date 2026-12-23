-- Archway CRM v2.2.0: Ask history, auto-capture suggestions, and shared inbox thread states and notes
-- Enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

CREATE TABLE IF NOT EXISTS public.crm_agent_ask_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  actor_id text NOT NULL,
  question text NOT NULL,
  route_context text,
  record_object_slug text,
  record_id uuid,
  answer_markdown text NOT NULL,
  citations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  proposed_actions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  executed_actions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ai_provider text NOT NULL DEFAULT 'deterministic',
  ai_model text NOT NULL DEFAULT 'rule-engine-v1',
  latency_ms int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_agent_ask_sessions_recent_idx
  ON public.crm_agent_ask_sessions (org_id, created_at DESC);

-- One row per contact or company, whatever its status, so a dismissed suggestion is never raised again.
CREATE TABLE IF NOT EXISTS public.crm_capture_suggestions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  dedupe_key text NOT NULL,
  entity_kind text NOT NULL CHECK (entity_kind IN ('person', 'company', 'person_and_company')),
  action_kind text NOT NULL DEFAULT 'create' CHECK (action_kind IN ('create', 'enrich')),
  source_kind text NOT NULL CHECK (source_kind IN ('email', 'calendar', 'transcript', 'booking', 'deal_room')),
  source_ref text,
  source_snippet text,
  email_norm text,
  full_name text,
  first_name text,
  last_name text,
  job_title text,
  company_name text,
  company_domain text,
  matched_person_id uuid,
  matched_company_id uuid,
  confidence numeric(4,3) NOT NULL DEFAULT 0.800 CHECK (confidence >= 0 AND confidence <= 1),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed')),
  resolved_by text,
  resolved_at timestamptz,
  created_person_id uuid,
  created_company_id uuid,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS crm_capture_suggestions_queue_idx
  ON public.crm_capture_suggestions (org_id, status, confidence DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_inbox_thread_states (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  thread_key text NOT NULL,
  object_slug text NOT NULL,
  record_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'snoozed', 'closed')),
  assignee_actor_id text,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high', 'urgent')),
  snoozed_until timestamptz,
  tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, thread_key)
);

CREATE INDEX IF NOT EXISTS crm_inbox_thread_states_status_idx
  ON public.crm_inbox_thread_states (org_id, status, snoozed_until);

CREATE TABLE IF NOT EXISTS public.crm_inbox_thread_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  thread_key text NOT NULL,
  author_actor_id text NOT NULL,
  author_name text,
  body_text text NOT NULL,
  mentions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_inbox_thread_notes_thread_idx
  ON public.crm_inbox_thread_notes (org_id, thread_key, created_at ASC);

ALTER TABLE public.crm_worker_heartbeats ADD COLUMN IF NOT EXISTS snoozed_reopened int NOT NULL DEFAULT 0;
ALTER TABLE public.crm_worker_heartbeats ADD COLUMN IF NOT EXISTS captures_found int NOT NULL DEFAULT 0;

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY['crm_agent_ask_sessions', 'crm_capture_suggestions', 'crm_inbox_thread_states', 'crm_inbox_thread_notes'];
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
