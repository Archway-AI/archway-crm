-- Durable PostgreSQL-backed hourly agent mutation budgets and non-reclaimable
-- REST idempotency receipt_uncertain state under FORCE ROW LEVEL SECURITY.

CREATE TABLE IF NOT EXISTS public.crm_agent_mutation_budgets (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  principal_id text NOT NULL CHECK (length(btrim(principal_id)) BETWEEN 1 AND 200),
  window_start timestamptz NOT NULL,
  mutation_count integer NOT NULL DEFAULT 0 CHECK (mutation_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, principal_id, window_start)
);

ALTER TABLE public.crm_agent_mutation_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_agent_mutation_budgets FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_agent_mutation_budgets IS
  'Durable PostgreSQL-backed per-organization, per-agent hourly mutation budget counters shared across API processes and restarts.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_agent_mutation_budgets'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_agent_mutation_budgets
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_agent_mutation_budgets
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_agent_mutation_budgets TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_agent_mutation_budgets TO crm_backup;
  END IF;
END $$;

ALTER TABLE public.crm_rest_idempotency_keys
  DROP CONSTRAINT IF EXISTS crm_rest_idempotency_keys_state_check,
  DROP CONSTRAINT IF EXISTS crm_rest_idempotency_keys_check,
  ADD CONSTRAINT crm_rest_idempotency_keys_state_check
    CHECK (state IN ('in_progress', 'completed', 'receipt_uncertain')),
  ADD CONSTRAINT crm_rest_idempotency_keys_check
    CHECK (
      (state = 'in_progress' AND status_code IS NULL)
      OR (state = 'completed' AND status_code BETWEEN 100 AND 599)
      OR (state = 'receipt_uncertain' AND (status_code IS NULL OR status_code BETWEEN 100 AND 599))
    );
