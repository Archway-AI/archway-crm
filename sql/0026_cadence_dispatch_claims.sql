-- One irreversible handoff decision per step. A missing receipt is ambiguous
-- even when the worker has been offline for a long time.
CREATE TABLE IF NOT EXISTS public.crm_cadence_dispatch_claims (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  run_id uuid NOT NULL,
  step_index integer NOT NULL CHECK (step_index >= 0),
  transport text NOT NULL CHECK (transport IN ('adapter', 'sandbox', 'shadow')),
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  receipt_id text CHECK (btrim(receipt_id) <> ''),
  acknowledged_at timestamptz,
  PRIMARY KEY (org_id, run_id, step_index),
  FOREIGN KEY (org_id, run_id) REFERENCES public.crm_cadence_runs (org_id, id) ON DELETE CASCADE,
  CHECK ((receipt_id IS NULL) = (acknowledged_at IS NULL))
);

ALTER TABLE public.crm_cadence_dispatch_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_cadence_dispatch_claims FORCE ROW LEVEL SECURITY;
COMMENT ON TABLE public.crm_cadence_dispatch_claims IS
  'One delivery claim and its optional receipt for each cadence run step.';
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_policy
             WHERE polrelid = 'public.crm_cadence_dispatch_claims'::regclass AND polname = 'tenant_isolation') THEN
    ALTER POLICY tenant_isolation ON public.crm_cadence_dispatch_claims
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_cadence_dispatch_claims
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    GRANT SELECT, INSERT (org_id, run_id, step_index, transport), UPDATE (receipt_id, acknowledged_at)
      ON public.crm_cadence_dispatch_claims TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_cadence_dispatch_claims TO crm_backup;
  END IF;
END $$;

-- Preserve poll order on upgrades from the earlier approval-only candidate.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.crm_cadence_runs'::regclass AND attname = 'approval_polled_at' AND NOT attisdropped
  ) THEN
    ALTER TABLE public.crm_cadence_runs RENAME COLUMN approval_polled_at TO scheduler_polled_at;
  END IF;
END $$;
ALTER TABLE public.crm_cadence_runs ADD COLUMN IF NOT EXISTS scheduler_polled_at timestamptz;
