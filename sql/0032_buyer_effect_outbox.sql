-- Transactional buyer-effect outbox for quote acceptance and public booking post-commit side effects.
CREATE TABLE IF NOT EXISTS public.crm_buyer_effect_outbox (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  effect_key text NOT NULL CHECK (length(effect_key) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('quote_accepted', 'booking_created')),
  payload_json jsonb NOT NULL,
  step_receipts_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'completed', 'dead_letter')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, effect_key),
  CHECK ((next_attempt_at IS NULL) = (status IN ('completed', 'dead_letter')))
);

CREATE INDEX IF NOT EXISTS crm_buyer_effect_outbox_due_idx
  ON public.crm_buyer_effect_outbox (org_id, next_attempt_at)
  WHERE next_attempt_at IS NOT NULL;

ALTER TABLE public.crm_buyer_effect_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_buyer_effect_outbox FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_buyer_effect_outbox IS
  'Transactional outbox for durable post-commit buyer quote acceptance and public booking side effects with per-step idempotency receipts.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_buyer_effect_outbox'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_buyer_effect_outbox
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_buyer_effect_outbox
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_buyer_effect_outbox TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_buyer_effect_outbox TO crm_backup;
  END IF;
END $$;
