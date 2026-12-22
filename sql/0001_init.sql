-- Archway CRM Postgres 18 Control & Data Plane Schema
-- Fail-closed multi-tenancy via FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).
-- Zero runtime DDL; O(1) pg_catalog footprint regardless of tenant or custom object count.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ============================================================================
-- 1. METADATA CATALOG & GOVERNANCE DEFINITIONS
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.crm_object_definitions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  singular_name text NOT NULL,
  plural_name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('standard', 'custom')),
  storage_table text NOT NULL,
  validation_rules_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_field_definitions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{0,62}$'),
  label text NOT NULL,
  field_type text NOT NULL CHECK (
    field_type IN (
      'text','select','number','money','date','timestamptz',
      'boolean','uuid','email','phone','url','formula','ai_magic'
    )
  ),
  is_required boolean NOT NULL DEFAULT false,
  is_unique boolean NOT NULL DEFAULT false,
  is_indexed boolean NOT NULL DEFAULT false,
  pii_class text NOT NULL DEFAULT 'none' CHECK (pii_class IN ('none','internal','pii','restricted')),
  formula_expr text,
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, object_id, id),
  UNIQUE (org_id, object_id, slug),
  FOREIGN KEY (org_id, object_id) REFERENCES public.crm_object_definitions (org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.crm_relation_definitions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  source_object_slug text NOT NULL,
  target_object_slug text NOT NULL,
  cardinality text NOT NULL DEFAULT 'N:M' CHECK (cardinality IN ('1:N','N:1','N:M')),
  role_enum_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  inverse_slug text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_pipelines (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_pipeline_stages (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  pipeline_id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  name text NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  probability_bps smallint NOT NULL DEFAULT 0 CHECK (probability_bps BETWEEN 0 AND 10000),
  stage_category text NOT NULL DEFAULT 'open' CHECK (stage_category IN ('open','won','lost')),
  rotting_days integer CHECK (rotting_days IS NULL OR rotting_days > 0),
  stage_gate_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, pipeline_id, slug),
  FOREIGN KEY (org_id, pipeline_id) REFERENCES public.crm_pipelines (org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.crm_views (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  name text NOT NULL,
  object_slug text NOT NULL,
  view_type text NOT NULL DEFAULT 'table' CHECK (view_type IN ('table','kanban','calendar')),
  filter_ast_json jsonb,
  sort_json jsonb,
  visibility text NOT NULL DEFAULT 'workspace' CHECK (visibility IN ('private','team','workspace')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

-- ============================================================================
-- 2. SUB-ORG TEAMS & TERRITORIES
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.crm_teams (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  name text NOT NULL,
  territory_filter_ast_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_team_members (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  team_id uuid NOT NULL,
  user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, team_id, user_id),
  FOREIGN KEY (org_id, team_id) REFERENCES public.crm_teams (org_id, id) ON DELETE CASCADE
);

-- ============================================================================
-- 3. FIRST-CLASS B2B CORE OBJECTS (COMPANIES, PEOPLE, DEALS, QUOTES, LISTS)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.crm_companies (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  name text NOT NULL,
  domain_norm text,
  parent_company_id uuid,
  industry text,
  arr_cents bigint CHECK (arr_cents IS NULL OR arr_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  owner_id text,
  team_id uuid,
  visibility_scope text NOT NULL DEFAULT 'org' CHECK (visibility_scope IN ('org','team','owner_only')),
  lifecycle_stage text NOT NULL DEFAULT 'prospect',
  commerce_company_id text,
  cdp_account_id text,
  external_refs jsonb NOT NULL DEFAULT '{}'::jsonb,
  custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, parent_company_id) REFERENCES public.crm_companies (org_id, id),
  FOREIGN KEY (org_id, team_id) REFERENCES public.crm_teams (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS crm_companies_org_domain_uidx
  ON public.crm_companies (org_id, domain_norm)
  WHERE domain_norm IS NOT NULL AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_companies_org_owner_idx
  ON public.crm_companies (org_id, owner_id, created_at DESC)
  WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS public.crm_people (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  first_name text,
  last_name text,
  primary_email_norm text,
  emails_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  phones_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  title text,
  linkedin_url_norm text,
  company_id uuid,
  owner_id text,
  team_id uuid,
  visibility_scope text NOT NULL DEFAULT 'org' CHECK (visibility_scope IN ('org','team','owner_only')),
  relationship_score smallint NOT NULL DEFAULT 0 CHECK (relationship_score BETWEEN 0 AND 100),
  last_contacted_at timestamptz,
  cdp_profile_id text,
  helpdesk_contact_id text,
  consent_state text NOT NULL DEFAULT 'unknown' CHECK (consent_state IN ('unknown','granted','withdrawn')),
  custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, company_id) REFERENCES public.crm_companies (org_id, id),
  FOREIGN KEY (org_id, team_id) REFERENCES public.crm_teams (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS crm_people_org_email_uidx
  ON public.crm_people (org_id, primary_email_norm)
  WHERE primary_email_norm IS NOT NULL AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_people_org_company_idx
  ON public.crm_people (org_id, company_id)
  WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS public.crm_deals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  title text NOT NULL,
  pipeline_slug text NOT NULL DEFAULT 'sales',
  stage_slug text NOT NULL DEFAULT 'qualification',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','won','lost')),
  amount_cents bigint NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  probability_bps smallint NOT NULL DEFAULT 2500 CHECK (probability_bps BETWEEN 0 AND 10000),
  close_date date,
  loss_reason_code text,
  company_id uuid,
  primary_person_id uuid,
  owner_id text,
  team_id uuid,
  visibility_scope text NOT NULL DEFAULT 'org' CHECK (visibility_scope IN ('org','team','owner_only')),
  store_id text,
  subscription_contract_id text,
  stage_entered_at timestamptz NOT NULL DEFAULT now(),
  custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, company_id) REFERENCES public.crm_companies (org_id, id),
  FOREIGN KEY (org_id, primary_person_id) REFERENCES public.crm_people (org_id, id),
  FOREIGN KEY (org_id, team_id) REFERENCES public.crm_teams (org_id, id)
);

CREATE INDEX IF NOT EXISTS crm_deals_pipeline_stage_amount_idx
  ON public.crm_deals (org_id, pipeline_slug, stage_slug, amount_cents DESC, id DESC)
  WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS public.crm_deal_line_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  deal_id uuid NOT NULL,
  name text NOT NULL,
  sku text,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
  discount_bps smallint NOT NULL DEFAULT 0 CHECK (discount_bps BETWEEN 0 AND 10000),
  billing_interval text NOT NULL DEFAULT 'one_time' CHECK (billing_interval IN ('one_time','monthly','annual')),
  commerce_variant_id text,
  selling_plan_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, deal_id) REFERENCES public.crm_deals (org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.crm_quotes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  deal_id uuid NOT NULL,
  version_num integer NOT NULL CHECK (version_num > 0),
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','sent','accepted','expired','superseded')),
  price_list_ref text,
  total_cents bigint NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  recipient_email text,
  expires_at timestamptz,
  signed_at timestamptz,
  pdf_r2_key text,
  synced_to_deal boolean NOT NULL DEFAULT true,
  ledger_action_id text,
  ledger_receipt_id text,
  provider_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, deal_id, version_num),
  FOREIGN KEY (org_id, deal_id) REFERENCES public.crm_deals (org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.crm_quote_line_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  quote_id uuid NOT NULL,
  name text NOT NULL,
  sku text,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
  discount_bps smallint NOT NULL DEFAULT 0 CHECK (discount_bps BETWEEN 0 AND 10000),
  line_total_cents bigint NOT NULL CHECK (line_total_cents >= 0),
  billing_interval text NOT NULL DEFAULT 'one_time' CHECK (billing_interval IN ('one_time','monthly','annual')),
  commerce_variant_id text,
  selling_plan_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, quote_id) REFERENCES public.crm_quotes (org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.crm_lists (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  name text NOT NULL,
  target_object_slug text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS public.crm_list_entries (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  list_id uuid NOT NULL,
  record_id uuid NOT NULL,
  entry_values_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  added_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, list_id, record_id),
  FOREIGN KEY (org_id, list_id) REFERENCES public.crm_lists (org_id, id) ON DELETE CASCADE
);

-- ============================================================================
-- 4. CUSTOM OBJECTS + TYPED SIDE-INDEX + UNIQUENESS + GRAPH LINKS + REDIRECTS
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.crm_custom_records (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_id uuid NOT NULL,
  display_name text NOT NULL,
  owner_id text,
  team_id uuid,
  visibility_scope text NOT NULL DEFAULT 'org' CHECK (visibility_scope IN ('org','team','owner_only')),
  values_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (org_id, id),
  UNIQUE (org_id, object_id, id),
  FOREIGN KEY (org_id, object_id) REFERENCES public.crm_object_definitions (org_id, id),
  FOREIGN KEY (org_id, team_id) REFERENCES public.crm_teams (org_id, id)
);

CREATE INDEX IF NOT EXISTS crm_custom_records_org_obj_created_idx
  ON public.crm_custom_records (org_id, object_id, created_at DESC, id DESC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_custom_records_values_gin_idx
  ON public.crm_custom_records USING gin (values_json jsonb_path_ops)
  WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS public.crm_field_index (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_id uuid NOT NULL,
  field_id uuid NOT NULL,
  record_id uuid NOT NULL,
  val_text text,
  val_num numeric,
  val_ts timestamptz,
  val_bool boolean,
  val_uuid uuid,
  PRIMARY KEY (org_id, object_id, field_id, record_id),
  FOREIGN KEY (org_id, object_id, field_id) REFERENCES public.crm_field_definitions (org_id, object_id, id) ON DELETE CASCADE
);

-- Covering point-lookup index (Spike S1 planner finding: turns multi-field EXISTS probes into Index-Only Scans)
CREATE INDEX IF NOT EXISTS crm_fi_point_cover_idx
  ON public.crm_field_index (org_id, object_id, field_id, record_id)
  INCLUDE (val_text, val_num, val_ts, val_bool, val_uuid);

-- Typed partial B-tree indexes for range & sort acceleration
CREATE INDEX IF NOT EXISTS crm_fi_num_desc_idx
  ON public.crm_field_index (org_id, object_id, field_id, val_num DESC, record_id DESC)
  WHERE val_num IS NOT NULL;

CREATE INDEX IF NOT EXISTS crm_fi_ts_idx
  ON public.crm_field_index (org_id, object_id, field_id, val_ts, record_id)
  WHERE val_ts IS NOT NULL;

CREATE INDEX IF NOT EXISTS crm_fi_text_idx
  ON public.crm_field_index (org_id, object_id, field_id, val_text, record_id)
  WHERE val_text IS NOT NULL;

CREATE INDEX IF NOT EXISTS crm_fi_bool_idx
  ON public.crm_field_index (org_id, object_id, field_id, val_bool, record_id)
  WHERE val_bool IS NOT NULL;

CREATE INDEX IF NOT EXISTS crm_fi_uuid_idx
  ON public.crm_field_index (org_id, object_id, field_id, val_uuid, record_id)
  WHERE val_uuid IS NOT NULL;

CREATE STATISTICS IF NOT EXISTS crm_fi_org_obj_field_stats (dependencies, ndistinct)
  ON org_id, object_id, field_id FROM public.crm_field_index;

CREATE TABLE IF NOT EXISTS public.crm_field_unique (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_id uuid NOT NULL,
  field_id uuid NOT NULL,
  norm_value text NOT NULL,
  record_id uuid NOT NULL,
  PRIMARY KEY (org_id, object_id, field_id, norm_value),
  UNIQUE (org_id, object_id, field_id, record_id),
  FOREIGN KEY (org_id, object_id, field_id) REFERENCES public.crm_field_definitions (org_id, object_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.crm_record_links (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  relation_slug text NOT NULL,
  source_object_slug text NOT NULL,
  source_record_id uuid NOT NULL,
  target_object_slug text NOT NULL,
  target_record_id uuid NOT NULL,
  role text,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, relation_slug, source_record_id, target_record_id)
);

CREATE INDEX IF NOT EXISTS crm_record_links_src_idx
  ON public.crm_record_links (org_id, source_object_slug, source_record_id, role);

CREATE INDEX IF NOT EXISTS crm_record_links_tgt_idx
  ON public.crm_record_links (org_id, target_object_slug, target_record_id, role);

-- Merge redirect tombstones (eliminates post-merge 404s for external references)
CREATE TABLE IF NOT EXISTS public.crm_record_redirects (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL,
  merged_from_id uuid NOT NULL,
  merged_into_id uuid NOT NULL CHECK (merged_from_id <> merged_into_id),
  reason text,
  merged_by text NOT NULL,
  merged_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, object_slug, merged_from_id)
);

-- ============================================================================
-- 5. ACTIVITIES, TASKS, MAILBOXES, BULK JOBS & IMMUTABLE AUDIT / CONFIG LOGS
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.crm_activities (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL,
  record_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('email','meeting','call','note','task_done','stage_change','quote_sent','deal_won','commerce_order','helpdesk_ticket','ledger_receipt')),
  summary text NOT NULL,
  body_text text,
  body_r2_key text,
  visibility_level text NOT NULL DEFAULT 'workspace' CHECK (visibility_level IN ('metadata_only','subject_only','full_content','workspace','private')),
  actor_kind text NOT NULL DEFAULT 'person' CHECK (actor_kind IN ('person','agent','flow','sync')),
  actor_id text NOT NULL,
  ledger_action_id text,
  ledger_receipt_id text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_activities_org_rec_idx
  ON public.crm_activities (org_id, object_slug, record_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_tasks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text,
  record_id uuid,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','cancelled')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  assignee_id text,
  due_at timestamptz,
  cadence_run_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.crm_mailboxes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  owner_id text NOT NULL,
  email_address text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('gmail','m365','imap_smtp','bcc')),
  connect_binding_ref text CHECK (connect_binding_ref IS NULL OR connect_binding_ref ~ '^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$'),
  privacy_tier text NOT NULL DEFAULT 'metadata_only' CHECK (privacy_tier IN ('metadata_only','subject_and_metadata','full_content')),
  daily_send_cap integer NOT NULL DEFAULT 100 CHECK (daily_send_cap BETWEEN 1 AND 500),
  cursor_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','revoked','error')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, email_address)
);

CREATE TABLE IF NOT EXISTS public.crm_bulk_jobs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  kind text NOT NULL CHECK (kind IN ('ingest','export')),
  object_slug text NOT NULL,
  unique_field text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed')),
  input_r2_key text,
  result_r2_key text,
  error_csv_r2_key text,
  processed_rows integer NOT NULL DEFAULT 0,
  failed_rows integer NOT NULL DEFAULT 0,
  error_summary_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  temporal_workflow_id text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.crm_audit_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL,
  record_id uuid NOT NULL,
  action text NOT NULL,
  source_kind text NOT NULL DEFAULT 'api' CHECK (source_kind IN ('ui','api','agent','flow','sync','bulk','cli')),
  actor_kind text NOT NULL CHECK (actor_kind IN ('person','agent','flow','sync')),
  actor_id text NOT NULL,
  ledger_receipt_id text,
  field_changes_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_audit_events_org_rec_idx
  ON public.crm_audit_events (org_id, object_slug, record_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_config_revisions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  revision text NOT NULL,
  plan_hash text NOT NULL,
  content_sha256 text NOT NULL,
  snapshot_json jsonb NOT NULL,
  applied_by text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);

CREATE INDEX IF NOT EXISTS crm_config_revisions_latest_idx
  ON public.crm_config_revisions (org_id, applied_at DESC);

-- ============================================================================
-- 6. IMMUTABILITY TRIGGERS (APPEND-ONLY AUDIT & CONFIG HISTORY)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.crm_reject_immutable_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION '% is immutable and append-only (cannot %)', TG_TABLE_NAME, TG_OP;
END $$;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['crm_audit_events', 'crm_config_revisions'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', tbl || '_immutable', tbl);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.crm_reject_immutable_change()', tbl || '_immutable', tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', tbl || '_no_truncate', tbl);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.crm_reject_immutable_change()', tbl || '_no_truncate', tbl);
  END LOOP;
END $$;

-- ============================================================================
-- 7. FAIL-CLOSED FORCE ROW LEVEL SECURITY ON EVERY TENANT TABLE
-- ============================================================================

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'crm_object_definitions',
    'crm_field_definitions',
    'crm_relation_definitions',
    'crm_pipelines',
    'crm_pipeline_stages',
    'crm_views',
    'crm_teams',
    'crm_team_members',
    'crm_companies',
    'crm_people',
    'crm_deals',
    'crm_deal_line_items',
    'crm_quotes',
    'crm_quote_line_items',
    'crm_lists',
    'crm_list_entries',
    'crm_custom_records',
    'crm_field_index',
    'crm_field_unique',
    'crm_record_links',
    'crm_record_redirects',
    'crm_activities',
    'crm_tasks',
    'crm_mailboxes',
    'crm_bulk_jobs',
    'crm_audit_events',
    'crm_config_revisions'
  ] LOOP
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
