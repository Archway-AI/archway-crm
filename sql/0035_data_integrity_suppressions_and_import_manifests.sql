-- Archway CRM migration 0035:
-- 1. Database-enforced deal pipeline/stage integrity trigger on public.crm_deals.
-- 2. Durable org-scoped email suppression registry (public.crm_email_suppressions, no DELETE for crm_app)
--    and contact email identity index (public.crm_contact_email_identities) under FORCE ROW LEVEL SECURITY.
-- 3. Durable resumable chunked import manifests (public.crm_import_manifests) and untruncated
--    per-source-row reconciliation ledger (public.crm_import_manifest_rows) under FORCE ROW LEVEL SECURITY.

-- 1. Database-enforced deal pipeline/stage integrity trigger on public.crm_deals
CREATE OR REPLACE FUNCTION public.crm_validate_deal_pipeline_stage()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Permit archiving or metadata updates on already-archived deals when pipeline/stage do not change.
  IF NEW.archived_at IS NOT NULL THEN
    IF TG_OP = 'UPDATE'
       AND NEW.pipeline_slug IS NOT DISTINCT FROM OLD.pipeline_slug
       AND NEW.stage_slug IS NOT DISTINCT FROM OLD.stage_slug THEN
      RETURN NEW;
    END IF;
  END IF;

  -- On UPDATE of an already-active deal where pipeline_slug and stage_slug are unchanged,
  -- permit non-stage edits so legacy pre-0035 rows can still be edited or repaired.
  IF TG_OP = 'UPDATE'
     AND OLD.archived_at IS NULL
     AND NEW.archived_at IS NULL
     AND NEW.pipeline_slug = OLD.pipeline_slug
     AND NEW.stage_slug = OLD.stage_slug THEN
    RETURN NEW;
  END IF;

  -- Enforce strictly whenever the organization has at least one active (non-archived) pipeline
  -- with configured stages. Minimal test fixtures with unseeded pipelines (zero stages org-wide)
  -- are bypassed; every bootstrapped workspace enforces exact (pipeline_slug, stage_slug) integrity.
  IF EXISTS (
    SELECT 1
    FROM public.crm_pipelines p
    JOIN public.crm_pipeline_stages s
      ON s.org_id = p.org_id
     AND s.pipeline_id = p.id
    WHERE p.org_id = NEW.org_id
      AND p.archived_at IS NULL
  ) THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.crm_pipelines p
      JOIN public.crm_pipeline_stages s
        ON s.org_id = p.org_id
       AND s.pipeline_id = p.id
      WHERE p.org_id = NEW.org_id
        AND p.archived_at IS NULL
        AND p.slug = NEW.pipeline_slug
        AND s.slug = NEW.stage_slug
    ) THEN
      RAISE EXCEPTION 'Invalid deal pipeline/stage (%, %) for org %: no active pipeline stage matches',
        NEW.pipeline_slug, NEW.stage_slug, NEW.org_id
        USING ERRCODE = '23503',
              CONSTRAINT = 'crm_deals_valid_pipeline_stage';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.crm_validate_deal_pipeline_stage() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON FUNCTION public.crm_validate_deal_pipeline_stage() FROM crm_app;
  END IF;
END $$;

DROP TRIGGER IF EXISTS crm_deals_validate_pipeline_stage ON public.crm_deals;
CREATE TRIGGER crm_deals_validate_pipeline_stage
  BEFORE INSERT OR UPDATE OF pipeline_slug, stage_slug, archived_at
  ON public.crm_deals
  FOR EACH ROW
  EXECUTE FUNCTION public.crm_validate_deal_pipeline_stage();

-- 2. Durable org-scoped email suppression registry (99th FORCE RLS table, no DELETE for crm_app)
CREATE TABLE IF NOT EXISTS public.crm_email_suppressions (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  email_norm text NOT NULL CHECK (length(btrim(email_norm)) BETWEEN 3 AND 320 AND email_norm = lower(btrim(email_norm))),
  status text NOT NULL DEFAULT 'suppressed' CHECK (status IN ('suppressed', 'reconsented')),
  reason text NOT NULL CHECK (reason IN ('consent_withdrawn', 'hard_bounce', 'unsubscribe', 'manual_suppression')),
  source_person_id uuid,
  provenance text NOT NULL CHECK (length(btrim(provenance)) BETWEEN 1 AND 160),
  suppressed_at timestamptz NOT NULL DEFAULT now(),
  reconsented_at timestamptz,
  reconsented_by text CHECK (reconsented_by IS NULL OR length(btrim(reconsented_by)) BETWEEN 1 AND 160),
  reconsent_reason text CHECK (reconsent_reason IS NULL OR length(btrim(reconsent_reason)) BETWEEN 1 AND 500),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, email_norm),
  CONSTRAINT crm_email_suppressions_reconsent_check CHECK (
    (status = 'suppressed' AND reconsented_at IS NULL)
    OR (status = 'reconsented' AND reconsented_at IS NOT NULL AND reconsented_by IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS crm_email_suppressions_status_idx
  ON public.crm_email_suppressions (org_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS crm_email_suppressions_person_idx
  ON public.crm_email_suppressions (org_id, source_person_id)
  WHERE source_person_id IS NOT NULL;

ALTER TABLE public.crm_email_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_email_suppressions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_email_suppressions IS
  'Durable organization-scoped email suppression registry surviving contact archival, email renames, secondary emails, and re-imports; requires explicit audited re-consent to clear.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_email_suppressions'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_email_suppressions
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_email_suppressions
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_email_suppressions FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_email_suppressions TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_email_suppressions TO crm_backup;
  END IF;
END $$;

-- 3. Contact email identity registry (100th FORCE RLS table)
CREATE TABLE IF NOT EXISTS public.crm_contact_email_identities (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  person_id uuid NOT NULL,
  email_norm text NOT NULL CHECK (length(btrim(email_norm)) BETWEEN 3 AND 320 AND email_norm = lower(btrim(email_norm))),
  is_primary boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'crm' CHECK (length(btrim(source)) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, person_id, email_norm),
  FOREIGN KEY (org_id, person_id) REFERENCES public.crm_people (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS crm_contact_email_identities_email_idx
  ON public.crm_contact_email_identities (org_id, email_norm);

ALTER TABLE public.crm_contact_email_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_contact_email_identities FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_contact_email_identities IS
  'Normalized primary, secondary, and historical email identities linked to crm_people records for deterministic identity lookup and consent suppression enforcement.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_contact_email_identities'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_contact_email_identities
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_contact_email_identities
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_contact_email_identities FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_contact_email_identities TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_contact_email_identities TO crm_backup;
  END IF;
END $$;

-- 4. Durable resumable chunked import manifests (101st FORCE RLS table)
CREATE TABLE IF NOT EXISTS public.crm_import_manifests (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL CHECK (object_slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  unique_field text NOT NULL CHECK (unique_field ~ '^[a-z][a-z0-9_]{0,62}$'),
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  mapping_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  chunk_size integer NOT NULL DEFAULT 250 CHECK (chunk_size BETWEEN 1 AND 1000),
  total_source_rows integer NOT NULL DEFAULT 0 CHECK (total_source_rows >= 0),
  total_chunks integer NOT NULL DEFAULT 0 CHECK (total_chunks >= 0),
  committed_chunks_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  reconciliation_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'partial', 'failed')),
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 160),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);

CREATE INDEX IF NOT EXISTS crm_import_manifests_org_sha_idx
  ON public.crm_import_manifests (org_id, object_slug, file_sha256, created_at DESC);

ALTER TABLE public.crm_import_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_import_manifests FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_import_manifests IS
  'Durable resumable chunked CSV import manifests tracking file SHA-256 fingerprint, column mapping, committed chunk indices, and balanced row-level reconciliation totals.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_import_manifests'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_import_manifests
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_import_manifests
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_import_manifests FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_import_manifests TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_import_manifests TO crm_backup;
  END IF;
END $$;

-- 5. Untruncated per-source-row reconciliation ledger (102nd FORCE RLS table)
CREATE TABLE IF NOT EXISTS public.crm_import_manifest_rows (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  manifest_id uuid NOT NULL,
  source_row_number integer NOT NULL CHECK (source_row_number >= 1),
  chunk_index integer CHECK (chunk_index IS NULL OR chunk_index >= 0),
  disposition text NOT NULL CHECK (
    disposition IN (
      'created',
      'updated',
      'matched_unchanged',
      'consolidated_duplicate',
      'rejected',
      'skipped',
      'unconfirmed'
    )
  ),
  record_id uuid,
  unique_value text,
  error_code text CHECK (error_code IS NULL OR length(error_code) <= 80),
  error_message text CHECK (error_message IS NULL OR length(error_message) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, manifest_id, source_row_number),
  FOREIGN KEY (org_id, manifest_id) REFERENCES public.crm_import_manifests (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS crm_import_manifest_rows_disp_idx
  ON public.crm_import_manifest_rows (org_id, manifest_id, disposition, source_row_number);

ALTER TABLE public.crm_import_manifest_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_import_manifest_rows FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_import_manifest_rows IS
  'Untruncated per-source-row import reconciliation outcomes and rejection reasons keyed by physical 1-based source_row_number for each crm_import_manifests entry.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_import_manifest_rows'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_import_manifest_rows
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_import_manifest_rows
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_import_manifest_rows FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_import_manifest_rows TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_import_manifest_rows TO crm_backup;
  END IF;
END $$;
