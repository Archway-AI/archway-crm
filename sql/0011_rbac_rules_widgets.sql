-- Archway CRM v1.7.0: Declarative Human RBAC Policies, Rule-Based Playbooks, and Custom Report Widgets
-- Enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

CREATE TABLE IF NOT EXISTS public.crm_role_policies (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  name text NOT NULL,
  description text,
  base_role text NOT NULL DEFAULT 'rep' CHECK (base_role IN ('admin','rep','read_only')),
  rules_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  assigned_actor_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_playbook_rules (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  name text NOT NULL,
  trigger_event text NOT NULL,
  object_slug text NOT NULL DEFAULT 'deal',
  enabled boolean NOT NULL DEFAULT true,
  filter_json jsonb,
  actions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS crm_playbook_rules_trigger_idx
  ON public.crm_playbook_rules (org_id, trigger_event)
  WHERE enabled;

CREATE TABLE IF NOT EXISTS public.crm_report_widgets (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  title text NOT NULL,
  widget_type text NOT NULL CHECK (widget_type IN ('kpi','bar','funnel','table')),
  object_slug text NOT NULL,
  metric text NOT NULL CHECK (metric IN ('count','sum_amount_cents','avg_amount_cents','sum_arr_cents')),
  group_by text,
  filter_json jsonb,
  display_order integer NOT NULL DEFAULT 0,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS crm_report_widgets_order_idx
  ON public.crm_report_widgets (org_id, display_order, slug);

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY['crm_role_policies', 'crm_playbook_rules', 'crm_report_widgets'];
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
