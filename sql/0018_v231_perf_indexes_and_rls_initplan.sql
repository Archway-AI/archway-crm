-- Archway CRM v2.3.1: Performance Indexes & 75-Table Postgres 18 RLS InitPlan Optimization
-- Keeps strict fail-closed FORCE ROW LEVEL SECURITY on every public.crm_* table while wrapping
-- current_setting('app.org_id', true) in a scalar subquery so PostgreSQL evaluates it once per statement.

-- 1. Hot-path operational B-tree & JSONB GIN indexes (eliminating top Neon sequential scans)
CREATE INDEX IF NOT EXISTS crm_tasks_org_status_prio_due_idx
  ON public.crm_tasks (org_id, status, priority, due_at);

CREATE INDEX IF NOT EXISTS crm_tasks_org_rec_idx
  ON public.crm_tasks (org_id, object_slug, record_id, created_at DESC);

CREATE INDEX IF NOT EXISTS crm_deals_org_open_amount_idx
  ON public.crm_deals (org_id, status, amount_cents DESC, id DESC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_deals_org_updated_idx
  ON public.crm_deals (org_id, updated_at DESC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_quotes_org_status_created_idx
  ON public.crm_quotes (org_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS crm_role_policies_actors_gin_idx
  ON public.crm_role_policies USING gin (assigned_actor_ids_json);

CREATE INDEX IF NOT EXISTS crm_activities_org_kind_occurred_idx
  ON public.crm_activities (org_id, kind, occurred_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS crm_bulk_jobs_org_created_idx
  ON public.crm_bulk_jobs (org_id, created_at DESC);

-- 2. Hybrid Search GIN FTS & pg_trgm indexes aligned with packages/db/src/search.ts predicates
CREATE INDEX IF NOT EXISTS crm_deals_fts_idx
  ON public.crm_deals USING gin (
    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(stage_slug, ''))
  );

CREATE INDEX IF NOT EXISTS crm_companies_fts_idx
  ON public.crm_companies USING gin (
    to_tsvector('english', coalesce(name, '') || ' ' || coalesce(industry, '') || ' ' || coalesce(domain_norm, ''))
  );

CREATE INDEX IF NOT EXISTS crm_people_fts_idx
  ON public.crm_people USING gin (
    to_tsvector('english', coalesce(first_name, '') || ' ' || coalesce(last_name, '') || ' ' || coalesce(title, '') || ' ' || coalesce(primary_email_norm, ''))
  );

CREATE INDEX IF NOT EXISTS crm_companies_name_domain_trgm_idx
  ON public.crm_companies USING gin ((coalesce(name, '') || ' ' || coalesce(domain_norm, '')) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS crm_activities_summary_trgm_idx
  ON public.crm_activities USING gin (summary gin_trgm_ops);

CREATE INDEX IF NOT EXISTS crm_quotes_title_trgm_idx
  ON public.crm_quotes USING gin (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS crm_account_memories_summary_trgm_idx
  ON public.crm_account_memories USING gin (summary gin_trgm_ops);

-- 3. Upgrade tenant_isolation FORCE RLS policies across all public.crm_* tables to scalar-subquery InitPlan form
DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT c.relname AS table_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname LIKE 'crm\_%' ESCAPE '\'
    ORDER BY c.relname
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies
      WHERE schemaname = 'public' AND tablename = rec.table_name AND policyname <> 'tenant_isolation'
    ) THEN
      RAISE EXCEPTION 'unexpected RLS policy on %; refusing unsafe migration', rec.table_name;
    END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', rec.table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', rec.table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', rec.table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (org_id = (SELECT NULLIF(btrim(current_setting(''app.org_id'', true)), ''''))) WITH CHECK (org_id = (SELECT NULLIF(btrim(current_setting(''app.org_id'', true)), '''')))',
      rec.table_name
    );
  END LOOP;
END $$;
