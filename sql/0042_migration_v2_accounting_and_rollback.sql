-- Archway CRM migration 0042:
-- Migration v2 row-level accounting, partial rollback state, provenance columns,
-- and staged CSV payload purge timestamp (keeps 111 FORCE ROW LEVEL SECURITY tables unchanged).

SET LOCAL lock_timeout = '5s';

-- 1. Extend crm_migration_jobs.status to include 'partially_rolled_back'
ALTER TABLE public.crm_migration_jobs
  DROP CONSTRAINT IF EXISTS crm_migration_jobs_status_check,
  ADD CONSTRAINT crm_migration_jobs_status_check
    CHECK (status IN (
      'staging',
      'planning',
      'running',
      'completed',
      'partial',
      'rolled_back',
      'partially_rolled_back',
      'failed'
    ));

-- 2. Extend crm_migration_job_items.action to include explicit 'unchanged' and 'suppressed'
--    plus nullable provenance columns (chunk_index, source_row_number, reason_code, error_message)
ALTER TABLE public.crm_migration_job_items
  DROP CONSTRAINT IF EXISTS crm_migration_job_items_action_check,
  ADD CONSTRAINT crm_migration_job_items_action_check
    CHECK (action IN (
      'created',
      'updated',
      'unchanged',
      'skipped',
      'rejected',
      'orphaned',
      'suppressed'
    ));

ALTER TABLE public.crm_migration_job_items
  ADD COLUMN IF NOT EXISTS chunk_index integer CHECK (chunk_index IS NULL OR chunk_index >= 0),
  ADD COLUMN IF NOT EXISTS source_row_number integer CHECK (source_row_number IS NULL OR source_row_number >= 1),
  ADD COLUMN IF NOT EXISTS reason_code text,
  ADD COLUMN IF NOT EXISTS error_message text;

COMMENT ON COLUMN public.crm_migration_job_items.chunk_index IS
  'Zero-based Migration v2 chunk index from which this source row originated.';

COMMENT ON COLUMN public.crm_migration_job_items.reason_code IS
  'Machine-readable disposition reason code (e.g., identical_existing_record, duplicate_skipped, missing_identity_key, dedupe_conflict).';

COMMENT ON COLUMN public.crm_migration_job_items.error_message IS
  'Human-readable diagnostic message for skipped, rejected, or orphaned source rows.';

-- 3. Track staged CSV payload purge timestamp while retaining reconciliation metadata
ALTER TABLE public.crm_migration_job_chunks
  ADD COLUMN IF NOT EXISTS payload_purged_at timestamptz;

COMMENT ON COLUMN public.crm_migration_job_chunks.payload_purged_at IS
  'Timestamp when staged CSV payload text was purged via DELETE /v1/migrations/jobs/:id/staged-payloads.';
