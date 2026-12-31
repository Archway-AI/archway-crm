-- Standalone self-hosted user accounts (scrypt password hashes) and
-- PostgreSQL-backed single-use Action Ledger warrants for standalone installs.

CREATE TABLE IF NOT EXISTS public.crm_local_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[a-zA-Z0-9_-]{1,64}$'),
  email text NOT NULL,
  email_norm text NOT NULL,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'manager', 'rep', 'read_only')),
  password_scrypt_hash text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, email_norm)
);

CREATE INDEX IF NOT EXISTS crm_local_users_org_active_idx
  ON public.crm_local_users (org_id, is_active, created_at DESC);

ALTER TABLE public.crm_local_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_local_users FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_local_users IS
  'Standalone email-and-password workspace users scoped per organization with scrypt password hashes.';

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_policy
             WHERE polrelid = 'public.crm_local_users'::regclass AND polname = 'tenant_isolation') THEN
    ALTER POLICY tenant_isolation ON public.crm_local_users
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_local_users
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.crm_local_warrants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL CHECK (org_id ~ '^[a-zA-Z0-9_-]{1,64}$'),
  action_id text NOT NULL,
  action text NOT NULL,
  target text NOT NULL,
  subject text NOT NULL,
  input_digest_sha256 text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'consumed', 'expired')),
  warrant_sha256 text,
  requested_by text NOT NULL,
  requested_actor_kind text NOT NULL DEFAULT 'human',
  approved_by text,
  summary text,
  reason text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, action_id)
);

CREATE INDEX IF NOT EXISTS crm_local_warrants_org_status_idx
  ON public.crm_local_warrants (org_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS crm_local_warrants_org_warrant_sha256_idx
  ON public.crm_local_warrants (org_id, warrant_sha256)
  WHERE warrant_sha256 IS NOT NULL;

ALTER TABLE public.crm_local_warrants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_local_warrants FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_local_warrants IS
  'Single-use target-bound Action Ledger warrants and pending approvals persisted locally for standalone self-hosting.';

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_policy
             WHERE polrelid = 'public.crm_local_warrants'::regclass AND polname = 'tenant_isolation') THEN
    ALTER POLICY tenant_isolation ON public.crm_local_warrants
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_local_warrants
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_local_users TO crm_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_local_warrants TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_local_users TO crm_backup;
    GRANT SELECT ON public.crm_local_warrants TO crm_backup;
  END IF;
END $$;
