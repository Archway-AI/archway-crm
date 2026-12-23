-- Archway CRM v1.8.0: Buyer Deal Room 2.0 (Mutual Action Plans, Q&A, Multi-Signer E-Sign) and Agent Eval Runs
-- Enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

CREATE TABLE IF NOT EXISTS public.crm_deal_room_milestones (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  deal_id uuid NOT NULL REFERENCES public.crm_deals(id) ON DELETE CASCADE,
  title text NOT NULL,
  owner_side text NOT NULL DEFAULT 'joint' CHECK (owner_side IN ('buyer','seller','joint')),
  owner_name text,
  due_date date,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','completed','blocked')),
  position integer NOT NULL DEFAULT 0,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_deal_room_milestones_deal_idx
  ON public.crm_deal_room_milestones (org_id, deal_id, position, id);

CREATE TABLE IF NOT EXISTS public.crm_deal_room_comments (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  deal_id uuid NOT NULL REFERENCES public.crm_deals(id) ON DELETE CASCADE,
  quote_id uuid REFERENCES public.crm_quotes(id) ON DELETE SET NULL,
  author_side text NOT NULL CHECK (author_side IN ('buyer','seller')),
  author_name text NOT NULL,
  author_email text,
  body_text text NOT NULL,
  activity_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_deal_room_comments_deal_idx
  ON public.crm_deal_room_comments (org_id, deal_id, created_at, id);

CREATE TABLE IF NOT EXISTS public.crm_quote_signers (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  quote_id uuid NOT NULL REFERENCES public.crm_quotes(id) ON DELETE CASCADE,
  signer_role text NOT NULL DEFAULT 'business' CHECK (signer_role IN ('business','legal','finance','executive')),
  signer_name text NOT NULL,
  signer_email text NOT NULL,
  signing_order integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','signed','declined')),
  po_number text,
  signed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, quote_id, signer_email)
);

CREATE TABLE IF NOT EXISTS public.crm_agent_eval_runs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  agent_slug text NOT NULL,
  model_label text NOT NULL,
  dataset_name text NOT NULL DEFAULT 'reply_intent_golden',
  case_count integer NOT NULL CHECK (case_count >= 0),
  accuracy_bps integer NOT NULL CHECK (accuracy_bps BETWEEN 0 AND 10000),
  opt_out_compliance_bps integer NOT NULL CHECK (opt_out_compliance_bps BETWEEN 0 AND 10000),
  stage_gate_violation_count integer NOT NULL DEFAULT 0 CHECK (stage_gate_violation_count >= 0),
  avg_latency_ms integer NOT NULL DEFAULT 0 CHECK (avg_latency_ms >= 0),
  passed_promotion_gate boolean NOT NULL DEFAULT false,
  results_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_agent_eval_runs_agent_idx
  ON public.crm_agent_eval_runs (org_id, agent_slug, created_at DESC);

-- Buyer Q&A is logged to crm_activities with actor_kind = 'buyer', which 0001 does not allow.
-- Widen that check once; replays find 'buyer' already present and leave the table alone.
DO $$
DECLARE
  old_check text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.crm_activities'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%actor_kind%''buyer''%'
  ) THEN
    RETURN;
  END IF;
  FOR old_check IN
    SELECT conname FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.crm_activities'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%actor_kind%'
  LOOP
    EXECUTE format('ALTER TABLE public.crm_activities DROP CONSTRAINT %I', old_check);
  END LOOP;
  ALTER TABLE public.crm_activities
    ADD CONSTRAINT crm_activities_actor_kind_check
    CHECK (actor_kind IN ('person','agent','flow','sync','buyer'));
END $$;

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY['crm_deal_room_milestones', 'crm_deal_room_comments', 'crm_quote_signers', 'crm_agent_eval_runs'];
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
