-- Archway CRM migration 0043:
-- Migration v2 durable source-identity ledger (112th FORCE ROW LEVEL SECURITY tenant table)
-- and additive historical task fields (`description`, `occurred_at`) on `public.crm_tasks`
-- so task descriptions and historical timestamps are preserved distinctly from `due_at`.

SET LOCAL lock_timeout = '5s';

-- =========================================================================
-- 1. DURABLE SOURCE-TO-TARGET IDENTITY LEDGER (112th FORCE RLS TABLE)
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.crm_migration_source_identities (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  source_provider text NOT NULL CHECK (source_provider IN ('salesforce', 'hubspot', 'folk', 'attio', 'apollo', 'generic')),
  source_workspace text NOT NULL DEFAULT '' CHECK (length(source_workspace) <= 160),
  source_object_type text NOT NULL CHECK (source_object_type IN ('company', 'person', 'deal', 'activity', 'task', 'list')),
  source_record_id text NOT NULL CHECK (length(btrim(source_record_id)) BETWEEN 1 AND 256),
  target_entity_type text NOT NULL CHECK (target_entity_type IN ('company', 'person', 'deal', 'activity', 'task', 'list')),
  target_record_id uuid NOT NULL,
  last_job_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_provider, source_workspace, source_object_type, source_record_id),
  FOREIGN KEY (org_id, last_job_id) REFERENCES public.crm_migration_jobs (org_id, id) ON DELETE SET NULL (last_job_id)
);

CREATE INDEX IF NOT EXISTS crm_migration_source_identities_org_target_idx
  ON public.crm_migration_source_identities (org_id, target_entity_type, target_record_id);

CREATE INDEX IF NOT EXISTS crm_migration_source_identities_org_job_idx
  ON public.crm_migration_source_identities (org_id, last_job_id)
  WHERE last_job_id IS NOT NULL;

ALTER TABLE public.crm_migration_source_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_migration_source_identities FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_migration_source_identities IS
  'Durable per-tenant mapping from external CRM provider source record IDs to Archway CRM target record UUIDs for idempotent re-imports and rollback cleanup.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_migration_source_identities'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_migration_source_identities
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_migration_source_identities
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

REVOKE ALL ON TABLE public.crm_migration_source_identities FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_migration_source_identities FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_migration_source_identities TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_migration_source_identities TO crm_backup;
  END IF;
END $$;

-- =========================================================================
-- 2. ADDITIVE HISTORICAL TASK FIELDS ON public.crm_tasks
-- =========================================================================

ALTER TABLE public.crm_tasks
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS occurred_at timestamptz;

COMMENT ON COLUMN public.crm_tasks.description IS
  'Optional task body or detailed notes preserved from native UI edits or external CRM migrations.';

COMMENT ON COLUMN public.crm_tasks.occurred_at IS
  'Optional historical activity or creation timestamp distinct from due_at, preserved across external CRM migrations.';
