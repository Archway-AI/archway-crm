-- Archway CRM v2.4.1: Harden SECURITY DEFINER search_path & Revoke Database TEMP
-- Additive, idempotent migration; requires 0001_init.sql, 0015_worker_heartbeats_and_org_discovery.sql,
-- and 0019_v24_agent_platform_parity.sql.
--
-- In PostgreSQL, omitting `pg_temp` from a function's `search_path` (including `public, pg_catalog`
-- or `pg_catalog`) still searches `pg_temp` FIRST. Hardening requires:
--   1. `SET search_path = pg_catalog, pg_temp` (`pg_temp` explicitly last) on every
--      SECURITY DEFINER function and helper/trigger function.
--   2. Schema-qualified table references in every function body.
--   3. `REVOKE TEMPORARY ON DATABASE <current_database()> FROM PUBLIC` (and `crm_app`),
--      plus `REVOKE ALL ON FUNCTION public.crm_discover_active_orgs(integer) FROM PUBLIC`.

DO $$
DECLARE
  v_fn text;
  v_missing text[];
  v_unhardened text;
  v_has_crm_app boolean;
  v_crm_app_super boolean := false;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.crm_discover_active_orgs(integer)',
    'public.crm_reject_immutable_change()',
    'public.crm_cosine_similarity(real[],real[])'
  ] LOOP
    IF to_regprocedure(v_fn) IS NULL THEN
      v_missing := array_append(v_missing, v_fn);
    END IF;
  END LOOP;

  IF array_length(v_missing, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'Apply migrations 0001..0019 before 0020_harden_definer_search_path_and_temp.sql. Missing functions: %',
      array_to_string(v_missing, ', ');
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app'
  ) INTO v_has_crm_app;

  IF v_has_crm_app THEN
    SELECT rolsuper INTO v_crm_app_super
      FROM pg_catalog.pg_roles
     WHERE rolname = 'crm_app';
  END IF;

  -- Pin `SET search_path = pg_catalog, pg_temp` on all CRM functions.
  ALTER FUNCTION public.crm_discover_active_orgs(integer) SET search_path = pg_catalog, pg_temp;
  ALTER FUNCTION public.crm_reject_immutable_change() SET search_path = pg_catalog, pg_temp;
  ALTER FUNCTION public.crm_cosine_similarity(real[], real[]) SET search_path = pg_catalog, pg_temp;

  -- Re-assert PUBLIC EXECUTE revocation on the SECURITY DEFINER function and immutable trigger function.
  REVOKE ALL ON FUNCTION public.crm_discover_active_orgs(integer) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.crm_reject_immutable_change() FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.crm_cosine_similarity(real[], real[]) FROM PUBLIC;

  IF v_has_crm_app THEN
    GRANT EXECUTE ON FUNCTION public.crm_discover_active_orgs(integer) TO crm_app;
    GRANT EXECUTE ON FUNCTION public.crm_cosine_similarity(real[], real[]) TO crm_app;
    REVOKE ALL ON FUNCTION public.crm_reject_immutable_change() FROM crm_app;
  END IF;

  -- Prevent non-owner roles from creating pg_temp objects to shadow catalog functions/operators.
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  IF v_has_crm_app THEN
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM %I', current_database(), 'crm_app');
  END IF;

  -- Fail closed if any non-extension SECURITY DEFINER function in public still lacks
  -- `search_path=pg_catalog, pg_temp`.
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text)
    INTO v_unhardened
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.prosecdef
     AND NOT EXISTS (
       SELECT 1
         FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass
          AND d.objid = p.oid
          AND d.deptype = 'e'
     )
     AND NOT (COALESCE(p.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog, pg_temp']);

  IF v_unhardened IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0020 aborted: SECURITY DEFINER function(s) still lack search_path=pg_catalog, pg_temp: %', v_unhardened;
  END IF;

  IF has_function_privilege('public', 'public.crm_discover_active_orgs(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Migration 0020 aborted: PUBLIC still holds EXECUTE on public.crm_discover_active_orgs(integer).';
  END IF;

  IF has_database_privilege('public', current_database(), 'TEMP') THEN
    RAISE EXCEPTION 'Migration 0020 aborted: PUBLIC still holds TEMPORARY privilege on database %.', current_database();
  END IF;

  IF v_has_crm_app AND NOT v_crm_app_super AND has_database_privilege('crm_app', current_database(), 'TEMP') THEN
    RAISE EXCEPTION 'Migration 0020 aborted: crm_app still holds TEMPORARY privilege on database %.', current_database();
  END IF;
END $$;
