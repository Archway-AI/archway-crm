-- Archway CRM v2.5.0: Multi-pipeline metadata, display ordering, currency, and safe archival.
-- Additive, idempotent migration on existing FORCE ROW LEVEL SECURITY table public.crm_pipelines.

ALTER TABLE public.crm_pipelines
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS display_order integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'USD',
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.crm_pipelines'::regclass
      AND conname = 'crm_pipelines_currency_check'
  ) THEN
    ALTER TABLE public.crm_pipelines
      ADD CONSTRAINT crm_pipelines_currency_check CHECK (currency ~ '^[A-Z]{3}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.crm_pipelines'::regclass
      AND conname = 'crm_pipelines_description_len_check'
  ) THEN
    ALTER TABLE public.crm_pipelines
      ADD CONSTRAINT crm_pipelines_description_len_check CHECK (description IS NULL OR char_length(description) <= 500);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS crm_pipelines_active_order_idx
  ON public.crm_pipelines (org_id, archived_at, display_order ASC, is_default DESC, slug ASC);

CREATE UNIQUE INDEX IF NOT EXISTS crm_pipelines_single_active_default_uidx
  ON public.crm_pipelines (org_id)
  WHERE is_default = true AND archived_at IS NULL;
