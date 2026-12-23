-- Archway CRM Wave 7 (v0.5.0-v0.8.0): State-of-the-Art Enterprise & Agent-First Schema
-- Adds 10 tenant-isolated tables (44 total) + additive columns under fail-closed FORCE ROW LEVEL SECURITY.
-- Zero raw provider credentials stored in Postgres (signing keys derived via HMAC or stored behind *_ref/*_sha256).

-- Additive deal forecast category & quote payment collection columns
ALTER TABLE public.crm_deals
  ADD COLUMN IF NOT EXISTS forecast_category text NOT NULL DEFAULT 'pipeline'
  CHECK (forecast_category IN ('omitted', 'pipeline', 'best_case', 'commit', 'closed'));

ALTER TABLE public.crm_quotes
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'unpaid'
  CHECK (payment_status IN ('unpaid', 'pending', 'paid', 'waived'));

ALTER TABLE public.crm_quotes
  ADD COLUMN IF NOT EXISTS payment_checkout_url text;

ALTER TABLE public.crm_quotes
  ADD COLUMN IF NOT EXISTS payment_reference text;

-- 1. Outbound Signed Webhook Subscriptions & Deliveries (DLQ + Replay)
CREATE TABLE IF NOT EXISTS public.crm_webhook_subscriptions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  name text NOT NULL,
  target_url text NOT NULL CHECK (target_url ~ '^https?://'),
  event_types_json jsonb NOT NULL DEFAULT '["*"]'::jsonb,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'disabled')),
  signing_key_hash text NOT NULL,
  max_retries smallint NOT NULL DEFAULT 5 CHECK (max_retries BETWEEN 0 AND 10),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);

CREATE INDEX IF NOT EXISTS crm_webhook_subs_active_idx
  ON public.crm_webhook_subscriptions (org_id, status);

CREATE TABLE IF NOT EXISTS public.crm_webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  subscription_id uuid NOT NULL,
  event_id text NOT NULL,
  event_name text NOT NULL,
  payload_json jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'retrying', 'dead_letter')),
  http_status integer,
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts smallint NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  next_retry_at timestamptz,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, subscription_id) REFERENCES public.crm_webhook_subscriptions (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS crm_webhook_deliveries_status_idx
  ON public.crm_webhook_deliveries (org_id, status, next_retry_at ASC, created_at DESC);

-- 2. First-Class Agent Principals (Scoped Keys, Autonomy Ladders & Instant Kill Switch)
CREATE TABLE IF NOT EXISTS public.crm_agent_principals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_-]{1,62}$'),
  display_name text NOT NULL,
  role text NOT NULL DEFAULT 'rep' CHECK (role IN ('read_only', 'rep', 'admin')),
  agent_profile text NOT NULL DEFAULT 'general' CHECK (agent_profile IN ('general', 'enrichment', 'sdr', 'deal_desk', 'analyst')),
  key_hash text NOT NULL,
  key_prefix text NOT NULL,
  autonomy_rung text NOT NULL DEFAULT 'human_approved' CHECK (autonomy_rung IN ('shadow_mode', 'human_approved', 'bounded_autonomous')),
  allowed_tools_json jsonb NOT NULL DEFAULT '["*"]'::jsonb,
  max_mutations_per_hour integer NOT NULL DEFAULT 120 CHECK (max_mutations_per_hour >= 0),
  max_auto_deal_cents bigint NOT NULL DEFAULT 0 CHECK (max_auto_deal_cents >= 0),
  accepted_decisions_count integer NOT NULL DEFAULT 0 CHECK (accepted_decisions_count >= 0),
  declined_decisions_count integer NOT NULL DEFAULT 0 CHECK (declined_decisions_count >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'killed')),
  killed_reason text,
  last_seen_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug),
  UNIQUE (key_hash)
);

CREATE INDEX IF NOT EXISTS crm_agent_principals_status_idx
  ON public.crm_agent_principals (org_id, status);

-- 3. Quarterly Rep & Team Quotas + Manager Forecast Commit Overrides
CREATE TABLE IF NOT EXISTS public.crm_rep_quotas (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  fiscal_quarter text NOT NULL CHECK (fiscal_quarter ~ '^\d{4}-Q[1-4]$'),
  owner_id text NOT NULL,
  team_id uuid,
  quota_cents bigint NOT NULL CHECK (quota_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  manager_commit_override_cents bigint CHECK (manager_commit_override_cents IS NULL OR manager_commit_override_cents >= 0),
  override_note text,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, fiscal_quarter, owner_id)
);

-- 4. Multi-Touch Campaign & Channel Attribution Touches
CREATE TABLE IF NOT EXISTS public.crm_deal_attribution_touches (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  deal_id uuid NOT NULL,
  person_id uuid,
  channel text NOT NULL,
  campaign_slug text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  weight_bps smallint NOT NULL DEFAULT 10000 CHECK (weight_bps BETWEEN 0 AND 10000),
  touched_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_deal_attribution_deal_idx
  ON public.crm_deal_attribution_touches (org_id, deal_id, touched_at ASC);

-- 5. CPQ Product Catalog, Price Books & Multi-Currency FX Rates (integer micros: 1,000,000 = 1.0)
CREATE TABLE IF NOT EXISTS public.crm_products (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  sku text NOT NULL,
  name text NOT NULL,
  description text,
  billing_interval text NOT NULL DEFAULT 'one_time' CHECK (billing_interval IN ('one_time', 'monthly', 'annual')),
  default_unit_price_cents bigint NOT NULL CHECK (default_unit_price_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  volume_tiers_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  commerce_variant_id text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, sku)
);

CREATE TABLE IF NOT EXISTS public.crm_price_books (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  name text NOT NULL,
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  default_discount_bps smallint NOT NULL DEFAULT 0 CHECK (default_discount_bps BETWEEN 0 AND 10000),
  entries_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_fx_rates (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  from_currency text NOT NULL CHECK (from_currency ~ '^[A-Z]{3}$'),
  to_currency text NOT NULL CHECK (to_currency ~ '^[A-Z]{3}$'),
  rate_micros bigint NOT NULL CHECK (rate_micros > 0),
  as_of_date date NOT NULL DEFAULT CURRENT_DATE,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, from_currency, to_currency)
);

-- 6. Institutional Account & Deal Memory (Objections, Concessions, Competitors, Enrichments)
CREATE TABLE IF NOT EXISTS public.crm_account_memories (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL,
  record_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('objection', 'concession', 'competitor', 'commitment', 'stakeholder_preference', 'enrichment')),
  summary text NOT NULL,
  details_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  confidence_bps smallint NOT NULL DEFAULT 8500 CHECK (confidence_bps BETWEEN 0 AND 10000),
  created_by text NOT NULL DEFAULT 'archway-agent',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_account_memories_rec_idx
  ON public.crm_account_memories (org_id, object_slug, record_id, created_at DESC);

CREATE INDEX IF NOT EXISTS crm_account_memories_fts_idx
  ON public.crm_account_memories USING gin (to_tsvector('english', summary));

-- 7. Two-Way Calendar Connections & Availability Rules
CREATE TABLE IF NOT EXISTS public.crm_calendar_connections (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  owner_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('google_calendar', 'm365_calendar', 'caldav', 'local')),
  calendar_email text NOT NULL,
  connect_binding_ref text CHECK (connect_binding_ref IS NULL OR connect_binding_ref ~ '^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$'),
  timezone text NOT NULL DEFAULT 'America/New_York',
  working_hours_json jsonb NOT NULL DEFAULT '{"days":[1,2,3,4,5],"startHour":9,"endHour":17,"slotMinutes":30,"bufferMinutes":15}'::jsonb,
  meeting_link_template text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, owner_id, calendar_email)
);

-- 8. Deal-Room Document Vault (W-9, MSA, SOC 2, Proposal PDFs)
CREATE TABLE IF NOT EXISTS public.crm_deal_documents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL,
  record_id uuid NOT NULL,
  title text NOT NULL,
  doc_kind text NOT NULL DEFAULT 'other' CHECK (doc_kind IN ('w9', 'msa', 'soc2', 'proposal_pdf', 'order_form', 'other')),
  storage_ref text NOT NULL,
  content_type text NOT NULL DEFAULT 'application/pdf',
  byte_size integer NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  share_with_buyer_portal boolean NOT NULL DEFAULT false,
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_deal_documents_rec_idx
  ON public.crm_deal_documents (org_id, object_slug, record_id, created_at DESC);

-- 9. Declarative Event-Driven Playbook Runs
CREATE TABLE IF NOT EXISTS public.crm_playbook_runs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  playbook_slug text NOT NULL,
  trigger_event_id text NOT NULL,
  trigger_event_name text NOT NULL,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'skipped')),
  actions_executed_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_message text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (org_id, playbook_slug, trigger_event_id)
);

CREATE INDEX IF NOT EXISTS crm_playbook_runs_org_idx
  ON public.crm_playbook_runs (org_id, started_at DESC);

DO $$
DECLARE
  table_name text;
  new_tables text[] := ARRAY[
    'crm_webhook_subscriptions',
    'crm_webhook_deliveries',
    'crm_agent_principals',
    'crm_rep_quotas',
    'crm_deal_attribution_touches',
    'crm_products',
    'crm_price_books',
    'crm_fx_rates',
    'crm_account_memories',
    'crm_calendar_connections',
    'crm_deal_documents',
    'crm_playbook_runs'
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
