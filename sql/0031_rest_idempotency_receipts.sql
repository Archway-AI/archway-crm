-- PostgreSQL-backed durable REST Idempotency-Key receipts surviving restarts
-- and multi-instance deployments under FORCE ROW LEVEL SECURITY.

CREATE TABLE IF NOT EXISTS public.crm_rest_idempotency_keys (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  actor_scope text NOT NULL CHECK (length(actor_scope) BETWEEN 1 AND 512),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  request_digest_sha256 text NOT NULL CHECK (request_digest_sha256 ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'in_progress' CHECK (state IN ('in_progress', 'completed')),
  status_code integer,
  content_type text,
  response_body text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, actor_scope, idempotency_key),
  CHECK (
    (state = 'in_progress' AND status_code IS NULL)
    OR (state = 'completed' AND status_code BETWEEN 100 AND 599)
  )
);

CREATE INDEX IF NOT EXISTS crm_rest_idempotency_keys_org_expires_idx
  ON public.crm_rest_idempotency_keys (org_id, expires_at);

ALTER TABLE public.crm_rest_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_rest_idempotency_keys FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_rest_idempotency_keys IS
  'PostgreSQL-backed REST Idempotency-Key receipts scoped per organization, actor, method, and path with SHA-256 request digests and expiry.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_rest_idempotency_keys'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_rest_idempotency_keys
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_rest_idempotency_keys
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_rest_idempotency_keys TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_rest_idempotency_keys TO crm_backup;
  END IF;
END $$;
