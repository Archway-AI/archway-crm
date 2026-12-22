-- Archway CRM Phase 3: Durable 1:1 Rep Outreach Cadence Runs (Temporal-backed)
-- Enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

CREATE TABLE IF NOT EXISTS public.crm_cadence_runs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  cadence_slug text NOT NULL CHECK (cadence_slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  mailbox_id uuid NOT NULL,
  person_id uuid NOT NULL,
  deal_id uuid,
  status text NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'paused', 'completed', 'stopped_reply', 'stopped_consent', 'stopped_deal_closed', 'cancelled')
  ),
  current_step integer NOT NULL DEFAULT 0 CHECK (current_step >= 0),
  steps_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  temporal_workflow_id text,
  started_by text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  stopped_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, mailbox_id) REFERENCES public.crm_mailboxes (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, person_id) REFERENCES public.crm_people (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS crm_cadence_runs_due_idx
  ON public.crm_cadence_runs (org_id, status, next_run_at ASC)
  WHERE status = 'active';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'crm_cadence_runs' AND policyname <> 'tenant_isolation') THEN
    RAISE EXCEPTION 'unexpected RLS policy on crm_cadence_runs; refusing unsafe bootstrap';
  END IF;
  ALTER TABLE public.crm_cadence_runs ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.crm_cadence_runs FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation ON public.crm_cadence_runs;
  CREATE POLICY tenant_isolation ON public.crm_cadence_runs
    USING (org_id = NULLIF(btrim(current_setting('app.org_id', true)), ''))
    WITH CHECK (org_id = NULLIF(btrim(current_setting('app.org_id', true)), ''));
END $$;
