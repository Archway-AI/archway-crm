-- Archway CRM Phase 4: Point-in-Time Pipeline Snapshots & Multi-Tenant Quotas
-- Every table enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

CREATE TABLE IF NOT EXISTS public.crm_pipeline_snapshots (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  snapshot_date date NOT NULL,
  pipeline_slug text NOT NULL,
  deal_id uuid NOT NULL,
  title text NOT NULL,
  stage_slug text NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'won', 'lost')),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  probability_bps smallint NOT NULL DEFAULT 0 CHECK (probability_bps BETWEEN 0 AND 10000),
  captured_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, snapshot_date, deal_id)
);

CREATE INDEX IF NOT EXISTS crm_pipeline_snapshots_date_idx
  ON public.crm_pipeline_snapshots (org_id, snapshot_date, pipeline_slug);

CREATE TABLE IF NOT EXISTS public.crm_org_quotas (
  org_id text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  max_records integer NOT NULL DEFAULT 100000 CHECK (max_records > 0),
  max_mailboxes integer NOT NULL DEFAULT 50 CHECK (max_mailboxes > 0),
  max_bulk_rows_per_job integer NOT NULL DEFAULT 25000 CHECK (max_bulk_rows_per_job > 0),
  api_rpm_limit integer NOT NULL DEFAULT 600 CHECK (api_rpm_limit > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['crm_pipeline_snapshots', 'crm_org_quotas'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = table_name AND policyname <> 'tenant_isolation') THEN
      RAISE EXCEPTION 'unexpected RLS policy on %; refusing unsafe bootstrap', table_name;
    END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (org_id = NULLIF(btrim(current_setting(''app.org_id'', true)), '''')) WITH CHECK (org_id = NULLIF(btrim(current_setting(''app.org_id'', true)), ''''))',
      table_name
    );
  END LOOP;
END $$;
