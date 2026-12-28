-- Separate from user-configured webhook subscriptions: Connections uses the
-- archway.event.v1 envelope and a deployment-owned URL and signing secret.
CREATE TABLE IF NOT EXISTS public.crm_connections_outbox (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  event_id text NOT NULL,
  destination_sha256 text NOT NULL,
  payload text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'delivered', 'dead_letter')),
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts > 0),
  lease_id uuid DEFAULT uuidv7(),
  next_attempt_at timestamptz DEFAULT now() + interval '60 seconds',
  http_status integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id),
  CHECK ((payload IS NULL) = (status = 'delivered')),
  CHECK ((next_attempt_at IS NULL) = (status IN ('delivered', 'dead_letter')))
);
CREATE INDEX IF NOT EXISTS crm_connections_outbox_due_idx
  ON public.crm_connections_outbox (destination_sha256, next_attempt_at, org_id)
  WHERE next_attempt_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS crm_connections_outbox_retention_idx
  ON public.crm_connections_outbox (updated_at, org_id) WHERE next_attempt_at IS NULL;
ALTER TABLE public.crm_connections_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_connections_outbox FORCE ROW LEVEL SECURITY;
COMMENT ON TABLE public.crm_connections_outbox IS
  'Outbound CRM events, destination hashes and retry state for Connections delivery.';
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_policy
             WHERE polrelid = 'public.crm_connections_outbox'::regclass AND polname = 'tenant_isolation') THEN
    ALTER POLICY tenant_isolation ON public.crm_connections_outbox
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_connections_outbox
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

-- Like crm_discover_active_orgs, only return tenant IDs. Even a newly created
-- tenant without a pipeline or mailbox must resume delivery after a restart.
CREATE OR REPLACE FUNCTION public.crm_connections_due_orgs(destination text)
RETURNS TABLE (org_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.org_id FROM public.crm_connections_outbox o
  WHERE (o.destination_sha256 = destination AND o.next_attempt_at <= now())
     OR (o.next_attempt_at IS NULL AND o.updated_at < now() - interval '7 days')
  GROUP BY o.org_id ORDER BY min(o.next_attempt_at), o.org_id LIMIT 8
$$;
REVOKE ALL ON FUNCTION public.crm_connections_due_orgs(text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    GRANT EXECUTE ON FUNCTION public.crm_connections_due_orgs(text) TO crm_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_connections_outbox TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_connections_outbox TO crm_backup;
  END IF;
END $$;
