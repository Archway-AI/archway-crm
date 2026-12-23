-- Archway CRM v2.1.0: Worker heartbeats (one row per org) and multi-org discovery for the background worker
-- Enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

-- Counters describe the most recent tick, not running totals.
CREATE TABLE IF NOT EXISTS public.crm_worker_heartbeats (
  org_id text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  status text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'degraded', 'error')),
  worker_version text NOT NULL DEFAULT '2.1.0',
  shadow_mode boolean NOT NULL DEFAULT false,
  last_tick_at timestamptz NOT NULL DEFAULT now(),
  webhooks_retried int NOT NULL DEFAULT 0,
  webhooks_delivered int NOT NULL DEFAULT 0,
  rotting_escalated int NOT NULL DEFAULT 0,
  mailboxes_polled int NOT NULL DEFAULT 0,
  cadences_advanced int NOT NULL DEFAULT 0,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY['crm_worker_heartbeats'];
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

-- Returns org ids only, across tenants. FORCE RLS binds the table owner too, so the role that owns this
-- function must be a superuser or have BYPASSRLS. Otherwise it returns no rows.
CREATE OR REPLACE FUNCTION public.crm_discover_active_orgs(max_orgs integer DEFAULT 500)
RETURNS TABLE (org_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT DISTINCT o.org_id
  FROM (
    SELECT r.org_id FROM public.crm_config_revisions r
    UNION
    SELECT d.org_id FROM public.crm_deals d
    UNION
    SELECT m.org_id FROM public.crm_mailboxes m
    UNION
    SELECT c.org_id FROM public.crm_cadence_runs c
  ) o
  ORDER BY o.org_id
  LIMIT GREATEST(1, LEAST(COALESCE(max_orgs, 500), 1000))
$$;

REVOKE ALL ON FUNCTION public.crm_discover_active_orgs(integer) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    GRANT EXECUTE ON FUNCTION public.crm_discover_active_orgs(integer) TO crm_app;
  END IF;
END $$;
