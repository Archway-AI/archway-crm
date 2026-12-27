-- Archway CRM Wave 2C Pilot: Canonical public.archway_org_id() RLS Helper
-- Forward-only migration defining public.archway_org_id() and upgrading every tenant-scoped
-- public.crm_* table's FORCE ROW LEVEL SECURITY policy to call (SELECT public.archway_org_id())
-- (PostgreSQL 18 InitPlan optimization), removing all raw current_setting() policies cleanly.

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.archway_org_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(pg_catalog.btrim(pg_catalog.current_setting('app.org_id', true)), '');
$$;

COMMENT ON FUNCTION public.archway_org_id() IS
  'Returns the transaction-local Archway CRM org_id GUC or NULL (fail-closed) for PG18 InitPlan RLS policies.';

REVOKE ALL ON FUNCTION public.archway_org_id() FROM PUBLIC;

DO $$
DECLARE
  rec record;
  role_rec record;
  v_missing_rls text;
  v_raw_policies text;
  v_dup_policies text;
BEGIN
  -- Grant EXECUTE to crm_app and any existing non-superuser login role already holding
  -- CRM table privileges so upgrades preserve runtime access before setup-app-role.sql re-runs.
  FOR role_rec IN
    SELECT r.rolname
    FROM pg_catalog.pg_roles r
    WHERE r.rolname <> current_user
      AND (
        r.rolname = 'crm_app'
        OR (
          NOT r.rolsuper
          AND r.rolcanlogin
          AND to_regclass('public.crm_object_definitions') IS NOT NULL
          AND has_table_privilege(r.oid, 'public.crm_object_definitions', 'SELECT')
        )
      )
    ORDER BY r.rolname
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.archway_org_id() TO %I', role_rec.rolname);
  END LOOP;

  -- Migrate every tenant-scoped public.crm_* table (excluding the global migration ledger)
  -- to the single canonical tenant_isolation policy backed by (SELECT public.archway_org_id()).
  FOR rec IN
    SELECT c.relname AS table_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname LIKE 'crm\_%' ESCAPE '\'
      AND c.relname <> 'crm_schema_migrations'
    ORDER BY c.relname
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = format('public.%I', rec.table_name)::regclass
        AND a.attname = 'org_id'
        AND NOT a.attisdropped
    ) THEN
      RAISE EXCEPTION 'Migration 0024 aborted: public.% lacks org_id column', rec.table_name;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = rec.table_name
        AND policyname <> 'tenant_isolation'
    ) THEN
      RAISE EXCEPTION 'Migration 0024 aborted: unexpected RLS policy on public.%', rec.table_name;
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', rec.table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', rec.table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', rec.table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (org_id = (SELECT public.archway_org_id())) WITH CHECK (org_id = (SELECT public.archway_org_id()))',
      rec.table_name
    );
  END LOOP;

  -- Ensure the migration ledger carries catalog documentation and no PUBLIC privileges.
  IF to_regclass('public.crm_schema_migrations') IS NOT NULL THEN
    COMMENT ON TABLE public.crm_schema_migrations IS
      'Durable SHA-256 migration ledger recording applied forward-only PostgreSQL migrations.';
    REVOKE ALL ON TABLE public.crm_schema_migrations FROM PUBLIC;
  END IF;

  -- Fail-closed post-migration catalog assertions inside the same transaction.
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
    INTO v_missing_rls
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind IN ('r', 'p')
     AND c.relname LIKE 'crm\_%' ESCAPE '\'
     AND c.relname <> 'crm_schema_migrations'
     AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity);

  IF v_missing_rls IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0024 aborted: tables missing ENABLE/FORCE RLS: %', v_missing_rls;
  END IF;

  SELECT string_agg(tablename || '.' || policyname, ', ' ORDER BY tablename, policyname)
    INTO v_raw_policies
    FROM pg_catalog.pg_policies
   WHERE schemaname = 'public'
     AND tablename LIKE 'crm\_%' ESCAPE '\'
     AND tablename <> 'crm_schema_migrations'
     AND (
       COALESCE(qual, '') ~* 'current_setting'
       OR COALESCE(with_check, '') ~* 'current_setting'
       OR COALESCE(qual, '') !~* 'archway_org_id\(\)'
       OR COALESCE(with_check, '') !~* 'archway_org_id\(\)'
     );

  IF v_raw_policies IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0024 aborted: tenant policies not using archway_org_id(): %', v_raw_policies;
  END IF;

  SELECT string_agg(tablename, ', ' ORDER BY tablename)
    INTO v_dup_policies
    FROM (
      SELECT tablename
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename LIKE 'crm\_%' ESCAPE '\'
        AND tablename <> 'crm_schema_migrations'
      GROUP BY tablename
      HAVING count(*) <> 1
    ) dup;

  IF v_dup_policies IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0024 aborted: tenant tables with duplicate or missing policies: %', v_dup_policies;
  END IF;
END $$;
