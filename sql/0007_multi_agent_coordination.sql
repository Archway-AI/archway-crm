-- Archway CRM v1.0.0: Multi-Agent Coordination Leases and Shared Cross-Bot Run & Handoff Log.
-- Every table enforces fail-closed FORCE ROW LEVEL SECURITY scoped to app.org_id.

CREATE TABLE IF NOT EXISTS public.crm_agent_leases (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL CHECK (object_slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  record_id uuid NOT NULL,
  holder_agent_slug text NOT NULL,
  lease_token text NOT NULL,
  purpose text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, object_slug, record_id)
);

CREATE INDEX IF NOT EXISTS crm_agent_leases_org_expires_idx
  ON public.crm_agent_leases (org_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_agent_runs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  agent_slug text NOT NULL,
  run_kind text NOT NULL CHECK (run_kind IN ('tool_call', 'workflow', 'handoff', 'proposal', 'eval')),
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('running', 'completed', 'handoff', 'blocked', 'failed')),
  object_slug text,
  record_id uuid,
  handoff_to_agent text,
  summary text NOT NULL,
  input_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_agent_runs_org_created_idx
  ON public.crm_agent_runs (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS crm_agent_runs_handoff_idx
  ON public.crm_agent_runs (org_id, handoff_to_agent, created_at DESC)
  WHERE handoff_to_agent IS NOT NULL;

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY[
    'crm_agent_leases',
    'crm_agent_runs'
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
