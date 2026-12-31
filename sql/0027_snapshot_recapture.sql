-- Existing snapshots stay visible until the same day is explicitly saved again.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.crm_pipeline_snapshots
  ADD COLUMN IF NOT EXISTS superseded_at timestamptz;

COMMENT ON COLUMN public.crm_pipeline_snapshots.superseded_at IS
  'Time a new capture for this same date excluded the deal. NULL for current members.';
