-- Archway CRM v1.1.0: Sealed OAuth 2.0 Token Vault & PKCE State Store
-- Every table enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).
-- Zero plaintext third-party credentials stored: only AES-256-GCM authenticated ciphertext bound via AAD to (org_id, binding_ref, provider, account_email).

CREATE TABLE IF NOT EXISTS public.crm_oauth_sealed_bindings (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  owner_id text NOT NULL,
  binding_ref text NOT NULL CHECK (binding_ref ~ '^vault:[A-Za-z][A-Za-z0-9._/-]{1,160}$'),
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft')),
  account_email text NOT NULL,
  scopes_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  key_version text NOT NULL DEFAULT 'v1',
  sealed_iv text NOT NULL,
  sealed_tag text NOT NULL,
  sealed_ciphertext text NOT NULL,
  token_expires_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'error')),
  last_refreshed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, binding_ref),
  UNIQUE (org_id, owner_id, provider, account_email)
);

CREATE INDEX IF NOT EXISTS crm_oauth_sealed_bindings_org_status_idx
  ON public.crm_oauth_sealed_bindings (org_id, status, provider, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_oauth_states (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  owner_id text NOT NULL,
  state_sha256 text NOT NULL CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft')),
  scope_preset text NOT NULL DEFAULT 'mail_and_calendar'
    CHECK (scope_preset IN ('mail_and_calendar', 'mail_only', 'calendar_only')),
  return_to text NOT NULL DEFAULT '/governance',
  key_version text NOT NULL DEFAULT 'v1',
  pkce_iv text NOT NULL,
  pkce_tag text NOT NULL,
  pkce_ciphertext text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, state_sha256)
);

CREATE INDEX IF NOT EXISTS crm_oauth_states_expires_idx
  ON public.crm_oauth_states (org_id, expires_at DESC);

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY[
    'crm_oauth_sealed_bindings',
    'crm_oauth_states'
  ];
BEGIN
  FOREACH table_name IN ARRAY new_tables LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies
      WHERE schemaname = 'public' AND tablename = table_name AND policyname <> 'tenant_isolation'
    ) THEN
      RAISE EXCEPTION 'unexpected RLS policy on %; refusing unsafe bootstrap', table_name;
    END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (org_id = NULLIF(btrim(current_setting(''app.org_id'', true)), '''')) WITH CHECK (org_id = NULLIF(btrim(current_setting(''app.org_id'', true)), ''''))',
      table_name
    );
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', table_name);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO crm_app', table_name);
    END IF;
  END LOOP;
END $$;
