-- Archway CRM migration 0040:
-- Wave 12 schema foundation adding 8 FORCE ROW LEVEL SECURITY tenant tables (103 -> 111)
-- plus additive columns for:
--   1. Migration v2 staging, chunking, provenance, and rollback (crm_migration_jobs,
--      crm_migration_job_chunks, crm_migration_job_items + crm_activities/crm_import_manifests cols)
--   2. Historical mailbox backfill & reply-routing verification probes (crm_mailbox_backfill_jobs,
--      crm_mailbox_reply_probes + deal-level crm_relationship_scores expansion)
--   3. Per-list custom attribute schemas & reversible record merge snapshots
--      (crm_record_merge_snapshots + crm_lists/crm_list_entries cols)
--   4. Canonical effective-dated subscriptions & revisions for multi-currency SaaS metrics
--      (crm_subscriptions, crm_subscription_revisions)

SET LOCAL lock_timeout = '5s';

-- =========================================================================
-- 1. MIGRATION V2: JOBS, CHUNKS, ITEMS & ADDITIVE PROVENANCE/ROLLBACK COLS
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.crm_migration_jobs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  source text NOT NULL CHECK (source IN ('salesforce', 'hubspot', 'folk', 'attio', 'apollo', 'generic')),
  status text NOT NULL DEFAULT 'staging' CHECK (status IN ('staging', 'planning', 'running', 'completed', 'partial', 'rolled_back', 'failed')),
  options_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(options_json) = 'object'),
  file_hashes_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(file_hashes_json) = 'object'),
  before_totals_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(before_totals_json) = 'object'),
  after_totals_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(after_totals_json) = 'object'),
  reconciliation_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(reconciliation_json) = 'object'),
  orphaned_associations_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(orphaned_associations_json) = 'array'),
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 160),
  committed_at timestamptz,
  rolled_back_at timestamptz,
  rolled_back_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);

CREATE INDEX IF NOT EXISTS crm_migration_jobs_org_status_created_idx
  ON public.crm_migration_jobs (org_id, status, created_at DESC);

ALTER TABLE public.crm_migration_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_migration_jobs FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_migration_jobs IS
  'Multi-entity CRM migration v2 jobs tracking staged files, pre/post totals, reconciliation reports, orphaned associations, and rollback metadata.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_migration_jobs'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_migration_jobs
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_migration_jobs
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_migration_jobs FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_migration_jobs TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_migration_jobs TO crm_backup;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.crm_migration_job_chunks (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  job_id uuid NOT NULL,
  entity_type text NOT NULL CHECK (entity_type IN ('company', 'person', 'deal', 'activity', 'list')),
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  row_start integer NOT NULL CHECK (row_start >= 0),
  row_count integer NOT NULL CHECK (row_count >= 0),
  payload_csv text NOT NULL,
  status text NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'committed', 'rolled_back', 'failed')),
  committed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, job_id, entity_type, chunk_index),
  FOREIGN KEY (org_id, job_id) REFERENCES public.crm_migration_jobs (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS crm_migration_job_chunks_org_job_status_idx
  ON public.crm_migration_job_chunks (org_id, job_id, status, entity_type, chunk_index);

ALTER TABLE public.crm_migration_job_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_migration_job_chunks FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_migration_job_chunks IS
  'Staged CSV chunks for resumable multi-entity Migration v2 jobs keyed by (org_id, job_id, entity_type, chunk_index).';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_migration_job_chunks'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_migration_job_chunks
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_migration_job_chunks
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_migration_job_chunks FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_migration_job_chunks TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_migration_job_chunks TO crm_backup;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.crm_migration_job_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  job_id uuid NOT NULL,
  entity_type text NOT NULL CHECK (entity_type IN ('company', 'person', 'deal', 'activity', 'task', 'record_link', 'list', 'list_entry', 'custom_field')),
  action text NOT NULL CHECK (action IN ('created', 'updated', 'skipped', 'rejected', 'orphaned')),
  record_id uuid,
  source_row_number integer CHECK (source_row_number IS NULL OR source_row_number >= 1),
  source_external_id text,
  before_snapshot_json jsonb,
  record_updated_at_after timestamptz,
  reverted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, job_id) REFERENCES public.crm_migration_jobs (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS crm_migration_job_items_org_job_entity_action_idx
  ON public.crm_migration_job_items (org_id, job_id, entity_type, action);

CREATE INDEX IF NOT EXISTS crm_migration_job_items_org_job_record_idx
  ON public.crm_migration_job_items (org_id, job_id, record_id);

ALTER TABLE public.crm_migration_job_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_migration_job_items FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_migration_job_items IS
  'Per-record Migration v2 execution ledger storing source provenance, pre-mutation snapshots, and rollback status for safe reversal.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_migration_job_items'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_migration_job_items
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_migration_job_items
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_migration_job_items FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_migration_job_items TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_migration_job_items TO crm_backup;
  END IF;
END $$;

ALTER TABLE public.crm_activities
  ADD COLUMN IF NOT EXISTS source_vendor text,
  ADD COLUMN IF NOT EXISTS source_external_id text;

COMMENT ON COLUMN public.crm_activities.source_vendor IS
  'External CRM vendor slug for migrated activities (e.g., hubspot, salesforce, attio) enabling idempotent re-import deduplication.';

COMMENT ON COLUMN public.crm_activities.source_external_id IS
  'Vendor-scoped external identifier for migrated activities paired with source_vendor.';

CREATE UNIQUE INDEX IF NOT EXISTS crm_activities_org_vendor_ext_uidx
  ON public.crm_activities (org_id, source_vendor, source_external_id)
  WHERE source_vendor IS NOT NULL AND source_external_id IS NOT NULL;

ALTER TABLE public.crm_import_manifests
  ADD COLUMN IF NOT EXISTS rolled_back_at timestamptz,
  ADD COLUMN IF NOT EXISTS rolled_back_by text;

ALTER TABLE public.crm_import_manifests
  DROP CONSTRAINT IF EXISTS crm_import_manifests_status_check,
  ADD CONSTRAINT crm_import_manifests_status_check
    CHECK (status IN ('running', 'completed', 'partial', 'failed', 'rolled_back'));

ALTER TABLE public.crm_import_manifest_rows
  ADD COLUMN IF NOT EXISTS before_snapshot_json jsonb,
  ADD COLUMN IF NOT EXISTS record_updated_at_after timestamptz,
  ADD COLUMN IF NOT EXISTS reverted_at timestamptz;

-- =========================================================================
-- 2. HISTORICAL MAILBOX BACKFILL, REPLY PROBES & DEAL RELATIONSHIP SCORES
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.crm_mailbox_backfill_jobs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  mailbox_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('gmail', 'm365', 'imap_smtp')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  window_days integer NOT NULL CHECK (window_days BETWEEN 1 AND 3650),
  anchor_at timestamptz NOT NULL,
  since_at timestamptz NOT NULL,
  max_messages integer NOT NULL DEFAULT 5000 CHECK (max_messages BETWEEN 1 AND 100000),
  checkpoint_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checkpoint_json) = 'object'),
  pages_processed integer NOT NULL DEFAULT 0 CHECK (pages_processed >= 0),
  messages_scanned integer NOT NULL DEFAULT 0 CHECK (messages_scanned >= 0),
  messages_imported integer NOT NULL DEFAULT 0 CHECK (messages_imported >= 0),
  messages_deduped integer NOT NULL DEFAULT 0 CHECK (messages_deduped >= 0),
  contacts_matched integer NOT NULL DEFAULT 0 CHECK (contacts_matched >= 0),
  retry_after_at timestamptz,
  last_error text,
  started_at timestamptz,
  completed_at timestamptz,
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 160),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, mailbox_id) REFERENCES public.crm_mailboxes (org_id, id) ON DELETE CASCADE,
  CONSTRAINT crm_mailbox_backfill_jobs_window_bounds_check CHECK (anchor_at >= since_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS crm_mailbox_backfill_active_uidx
  ON public.crm_mailbox_backfill_jobs (org_id, mailbox_id)
  WHERE status IN ('queued', 'running', 'paused');

CREATE INDEX IF NOT EXISTS crm_mailbox_backfill_jobs_org_status_retry_idx
  ON public.crm_mailbox_backfill_jobs (org_id, status, retry_after_at, updated_at DESC);

ALTER TABLE public.crm_mailbox_backfill_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_mailbox_backfill_jobs FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_mailbox_backfill_jobs IS
  'Resumable historical mailbox backfill jobs bounded by window_days and max_messages with single-active-job fencing per mailbox.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_mailbox_backfill_jobs'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_mailbox_backfill_jobs
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_mailbox_backfill_jobs
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_mailbox_backfill_jobs FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_mailbox_backfill_jobs TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_mailbox_backfill_jobs TO crm_backup;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.crm_mailbox_reply_probes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  mailbox_id uuid NOT NULL,
  probe_token_hash text NOT NULL,
  reply_to_address text NOT NULL CHECK (length(btrim(reply_to_address)) BETWEEN 3 AND 320),
  target_address text NOT NULL CHECK (length(btrim(target_address)) BETWEEN 3 AND 320),
  outbound_message_id text,
  outbound_rfc_message_id text,
  status text NOT NULL DEFAULT 'pending_send' CHECK (status IN ('pending_send', 'sent_awaiting_reply', 'verified_round_trip', 'outbound_only_verified', 'failed')),
  checks_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checks_json) = 'object'),
  error_code text,
  error_detail text,
  sent_at timestamptz,
  verified_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 160),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, mailbox_id) REFERENCES public.crm_mailboxes (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS crm_mailbox_reply_probes_org_mailbox_created_idx
  ON public.crm_mailbox_reply_probes (org_id, mailbox_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS crm_mailbox_reply_probes_org_token_hash_uidx
  ON public.crm_mailbox_reply_probes (org_id, probe_token_hash);

ALTER TABLE public.crm_mailbox_reply_probes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_mailbox_reply_probes FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_mailbox_reply_probes IS
  'End-to-end outbound and inbound reply-routing verification probes storing hashed probe tokens, transport checks, and round-trip timestamps.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_mailbox_reply_probes'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_mailbox_reply_probes
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_mailbox_reply_probes
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_mailbox_reply_probes FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_mailbox_reply_probes TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_mailbox_reply_probes TO crm_backup;
  END IF;
END $$;

ALTER TABLE public.crm_relationship_scores
  DROP CONSTRAINT IF EXISTS crm_relationship_scores_object_slug_check,
  ADD CONSTRAINT crm_relationship_scores_object_slug_check
    CHECK (object_slug IN ('company', 'person', 'deal'));

ALTER TABLE public.crm_relationship_scores
  ADD COLUMN IF NOT EXISTS touch_count integer NOT NULL DEFAULT 0 CHECK (touch_count >= 0),
  ADD COLUMN IF NOT EXISTS last_inbound_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_outbound_at timestamptz,
  ADD COLUMN IF NOT EXISTS response_rate_bps integer CHECK (response_rate_bps IS NULL OR response_rate_bps BETWEEN 0 AND 10000);

CREATE INDEX IF NOT EXISTS crm_relationship_scores_org_obj_score_idx
  ON public.crm_relationship_scores (org_id, object_slug, score DESC);

-- =========================================================================
-- 3. REVERSIBLE RECORD MERGE SNAPSHOTS & PER-LIST CUSTOM ATTRIBUTE SCHEMAS
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.crm_record_merge_snapshots (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  object_slug text NOT NULL CHECK (object_slug ~ '^[a-z][a-z0-9_]{1,62}$'),
  winner_id uuid NOT NULL,
  loser_id uuid NOT NULL CHECK (winner_id <> loser_id),
  status text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'undone')),
  reason text,
  winner_before_json jsonb NOT NULL CHECK (jsonb_typeof(winner_before_json) = 'object'),
  loser_before_json jsonb NOT NULL CHECK (jsonb_typeof(loser_before_json) = 'object'),
  winner_updated_at_after timestamptz NOT NULL,
  applied_fields_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(applied_fields_json) = 'array'),
  repointed_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(repointed_json) = 'object'),
  merged_by text NOT NULL CHECK (length(btrim(merged_by)) BETWEEN 1 AND 160),
  merged_at timestamptz NOT NULL DEFAULT now(),
  undone_by text,
  undone_at timestamptz,
  UNIQUE (org_id, id)
);

CREATE INDEX IF NOT EXISTS crm_record_merge_snapshots_org_obj_winner_idx
  ON public.crm_record_merge_snapshots (org_id, object_slug, winner_id, merged_at DESC);

CREATE INDEX IF NOT EXISTS crm_record_merge_snapshots_org_status_merged_idx
  ON public.crm_record_merge_snapshots (org_id, status, merged_at DESC);

ALTER TABLE public.crm_record_merge_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_record_merge_snapshots FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_record_merge_snapshots IS
  'Reversible record merge snapshots preserving pre-merge winner/loser state, repointed child references, and undo audit metadata.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_record_merge_snapshots'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_record_merge_snapshots
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_record_merge_snapshots
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_record_merge_snapshots FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_record_merge_snapshots TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_record_merge_snapshots TO crm_backup;
  END IF;
END $$;

ALTER TABLE public.crm_lists
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS attributes_schema_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(attributes_schema_json) = 'array'),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.crm_list_entries
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- =========================================================================
-- 4. CANONICAL EFFECTIVE-DATED SUBSCRIPTIONS & REVISIONS
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.crm_subscriptions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  company_id uuid NOT NULL,
  primary_person_id uuid,
  origin_deal_id uuid,
  latest_quote_id uuid,
  external_contract_key text,
  plan_name text NOT NULL CHECK (length(btrim(plan_name)) BETWEEN 1 AND 256),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  billing_interval text NOT NULL CHECK (billing_interval IN ('monthly', 'quarterly', 'annual', 'multi_year')),
  status text NOT NULL CHECK (status IN ('active', 'paused', 'churned', 'pending')),
  current_arr_cents bigint NOT NULL CHECK (current_arr_cents >= 0),
  current_mrr_cents bigint NOT NULL CHECK (current_mrr_cents >= 0),
  seat_count integer CHECK (seat_count IS NULL OR seat_count >= 0),
  started_on date NOT NULL,
  current_term_start date NOT NULL,
  current_term_end date NOT NULL CHECK (current_term_end >= current_term_start),
  auto_renew boolean NOT NULL DEFAULT true,
  churned_on date,
  churn_reason_code text,
  owner_id text,
  custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(custom_fields) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, company_id) REFERENCES public.crm_companies (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS crm_subscriptions_org_ext_key_uidx
  ON public.crm_subscriptions (org_id, external_contract_key)
  WHERE external_contract_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS crm_subscriptions_org_company_status_idx
  ON public.crm_subscriptions (org_id, company_id, status);

CREATE INDEX IF NOT EXISTS crm_subscriptions_org_status_term_end_idx
  ON public.crm_subscriptions (org_id, status, current_term_end);

CREATE INDEX IF NOT EXISTS crm_subscriptions_org_currency_status_idx
  ON public.crm_subscriptions (org_id, currency, status);

ALTER TABLE public.crm_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_subscriptions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_subscriptions IS
  'Canonical B2B subscription contracts per company tracking active ARR/MRR minor units, billing interval, term dates, renewal state, and churn metadata.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_subscriptions'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_subscriptions
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_subscriptions
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_subscriptions FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_subscriptions TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_subscriptions TO crm_backup;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.crm_subscription_revisions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  subscription_id uuid NOT NULL,
  revision_num integer NOT NULL CHECK (revision_num >= 1),
  event_type text NOT NULL CHECK (event_type IN ('new', 'renewal', 'expansion', 'contraction', 'churn', 'reactivation')),
  effective_from date NOT NULL,
  effective_to date CHECK (effective_to IS NULL OR effective_to >= effective_from),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  previous_arr_cents bigint NOT NULL DEFAULT 0 CHECK (previous_arr_cents >= 0),
  new_arr_cents bigint NOT NULL CHECK (new_arr_cents >= 0),
  delta_arr_cents bigint GENERATED ALWAYS AS (new_arr_cents - previous_arr_cents) STORED,
  previous_mrr_cents bigint NOT NULL DEFAULT 0 CHECK (previous_mrr_cents >= 0),
  new_mrr_cents bigint NOT NULL CHECK (new_mrr_cents >= 0),
  one_time_cents bigint NOT NULL DEFAULT 0 CHECK (one_time_cents >= 0),
  seat_count integer CHECK (seat_count IS NULL OR seat_count >= 0),
  source_deal_id uuid,
  source_quote_id uuid,
  line_items_snapshot_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(line_items_snapshot_json) = 'array'),
  notes text,
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 160),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, subscription_id, revision_num),
  FOREIGN KEY (org_id, subscription_id) REFERENCES public.crm_subscriptions (org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS crm_sub_revisions_source_quote_uidx
  ON public.crm_subscription_revisions (org_id, source_quote_id)
  WHERE source_quote_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS crm_sub_revisions_org_effective_idx
  ON public.crm_subscription_revisions (org_id, effective_from, effective_to);

CREATE INDEX IF NOT EXISTS crm_sub_revisions_org_event_effective_idx
  ON public.crm_subscription_revisions (org_id, event_type, effective_from);

CREATE INDEX IF NOT EXISTS crm_sub_revisions_org_sub_effective_idx
  ON public.crm_subscription_revisions (org_id, subscription_id, effective_from DESC);

ALTER TABLE public.crm_subscription_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_subscription_revisions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_subscription_revisions IS
  'Effective-dated immutable subscription revision ledger recording new, renewal, expansion, contraction, churn, and reactivation ARR/MRR deltas.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_subscription_revisions'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_subscription_revisions
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_subscription_revisions
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_subscription_revisions FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_subscription_revisions TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_subscription_revisions TO crm_backup;
  END IF;
END $$;
