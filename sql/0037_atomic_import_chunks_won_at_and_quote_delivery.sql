-- Archway CRM migration 0037:
-- 1. Durable per-chunk atomic execution receipts (public.crm_import_manifest_chunks) under
--    FORCE ROW LEVEL SECURITY (103rd FORCE RLS table; SELECT, INSERT, UPDATE only for crm_app).
-- 2. Stable won timestamp (public.crm_deals.won_at) backfilled from close_date/updated_at with
--    partial index so historical closed-won revenue never drifts across quarters on later edits.
-- 3. Quote delivery_uncertain status for non-idempotent transport ambiguity fail-closed recovery
--    plus authoritative quote pricing_metadata_json provenance column on public.crm_quotes.

SET LOCAL lock_timeout = '5s';

-- 1. Durable per-chunk atomic import receipts (103rd FORCE RLS table, no DELETE for crm_app)
CREATE TABLE IF NOT EXISTS public.crm_import_manifest_chunks (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  manifest_id uuid NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'committed')),
  row_start integer NOT NULL CHECK (row_start >= 0),
  row_count integer NOT NULL CHECK (row_count >= 0),
  created_count integer NOT NULL DEFAULT 0 CHECK (created_count >= 0),
  updated_count integer NOT NULL DEFAULT 0 CHECK (updated_count >= 0),
  skipped_count integer NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  rejected_count integer NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  committed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, manifest_id, chunk_index),
  FOREIGN KEY (org_id, manifest_id) REFERENCES public.crm_import_manifests (org_id, id) ON DELETE CASCADE,
  CONSTRAINT crm_import_manifest_chunks_status_committed_check CHECK (
    (status = 'processing' AND committed_at IS NULL)
    OR (status = 'committed' AND committed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS crm_import_manifest_chunks_status_idx
  ON public.crm_import_manifest_chunks (org_id, manifest_id, status, chunk_index);

ALTER TABLE public.crm_import_manifest_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_import_manifest_chunks FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_import_manifest_chunks IS
  'Durable per-chunk execution receipts for resumable CSV imports enforcing single atomic commit per (org_id, manifest_id, chunk_index) with zero unconfirmed rows.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_import_manifest_chunks'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_import_manifest_chunks
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_import_manifest_chunks
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_import_manifest_chunks FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_import_manifest_chunks TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_import_manifest_chunks TO crm_backup;
  END IF;
END $$;

-- Backfill committed chunk receipts from legacy pre-0037 crm_import_manifests.committed_chunks_json rows
-- so in-flight resumable manifests never lose or re-execute previously committed chunks across upgrades.
INSERT INTO public.crm_import_manifest_chunks (
  org_id,
  manifest_id,
  chunk_index,
  status,
  row_start,
  row_count,
  committed_at,
  created_at,
  updated_at
)
SELECT
  m.org_id,
  m.id,
  (elem.chunk_idx)::integer,
  'committed',
  (elem.chunk_idx)::integer * m.chunk_size,
  LEAST(m.chunk_size, GREATEST(0, m.total_source_rows - (elem.chunk_idx)::integer * m.chunk_size)),
  COALESCE(m.updated_at, m.created_at, now()),
  COALESCE(m.created_at, now()),
  COALESCE(m.updated_at, m.created_at, now())
FROM public.crm_import_manifests m
CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE
    WHEN jsonb_typeof(m.committed_chunks_json) = 'array' THEN m.committed_chunks_json
    ELSE '[]'::jsonb
  END
) AS elem(chunk_idx)
WHERE elem.chunk_idx ~ '^[0-9]{1,6}$'
  AND (elem.chunk_idx)::integer >= 0
ON CONFLICT (org_id, manifest_id, chunk_index) DO NOTHING;

-- 2. Stable won_at timestamp on public.crm_deals for historical won revenue attribution
ALTER TABLE public.crm_deals
  ADD COLUMN IF NOT EXISTS won_at timestamptz;

COMMENT ON COLUMN public.crm_deals.won_at IS
  'Timestamp when the deal entered won status; cleared if reopened so historical closed-won revenue stays anchored across later edits.';

UPDATE public.crm_deals
SET won_at = COALESCE((close_date::timestamp AT TIME ZONE 'UTC'), updated_at)
WHERE status = 'won' AND won_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_deals_org_won_at_idx
  ON public.crm_deals (org_id, won_at)
  WHERE status = 'won' AND archived_at IS NULL;

-- 3. Quote uncertain-delivery state and authoritative pricing calculation provenance
ALTER TABLE public.crm_quotes
  DROP CONSTRAINT IF EXISTS crm_quotes_delivery_status_check,
  ADD CONSTRAINT crm_quotes_delivery_status_check
    CHECK (delivery_status IN (
      'not_sent',
      'simulated',
      'queued',
      'provider_accepted',
      'delivered',
      'failed',
      'delivery_uncertain'
    ));

COMMENT ON COLUMN public.crm_quotes.delivery_status IS
  'Transport delivery state independent of quote business status (not_sent, simulated, queued, provider_accepted, delivered, failed, delivery_uncertain).';

ALTER TABLE public.crm_quotes
  ADD COLUMN IF NOT EXISTS pricing_metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.crm_quotes
  DROP CONSTRAINT IF EXISTS crm_quotes_pricing_metadata_json_check,
  ADD CONSTRAINT crm_quotes_pricing_metadata_json_check
    CHECK (jsonb_typeof(pricing_metadata_json) = 'object');

COMMENT ON COLUMN public.crm_quotes.pricing_metadata_json IS
  'Authoritative quote pricing calculation metadata (fx rates, rounding policy, currency exponent, calculated_at, subtotal/discount totals).';
