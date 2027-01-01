-- Atomic booking slot exclusion constraint (btree_gist) and quote delivery-state separation.
SET LOCAL lock_timeout = '5s';

CREATE EXTENSION IF NOT EXISTS btree_gist;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.crm_bookings'::regclass
      AND conname = 'crm_bookings_no_overlapping_confirmed_slots'
  ) THEN
    ALTER TABLE public.crm_bookings
      ADD CONSTRAINT crm_bookings_no_overlapping_confirmed_slots
      EXCLUDE USING gist (
        org_id WITH =,
        host_owner_id WITH =,
        tstzrange(slot_start_at, slot_end_at, '[)') WITH &&
      )
      WHERE (status = 'confirmed');
  END IF;
END $$;

ALTER TABLE public.crm_quotes
  ADD COLUMN IF NOT EXISTS delivery_status text NOT NULL DEFAULT 'not_sent'
    CHECK (delivery_status IN ('not_sent', 'simulated', 'queued', 'provider_accepted', 'delivered', 'failed')),
  ADD COLUMN IF NOT EXISTS delivery_attempts_json jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(delivery_attempts_json) = 'array'),
  ADD COLUMN IF NOT EXISTS buyer_room_url text;

COMMENT ON COLUMN public.crm_quotes.delivery_status IS
  'Transport delivery state independent of quote business status (not_sent, simulated, queued, provider_accepted, delivered, failed).';

COMMENT ON COLUMN public.crm_quotes.delivery_attempts_json IS
  'Append-only JSON array of quote delivery attempts with provider, message_id, delivery_status, links, ledger IDs, and errors.';

COMMENT ON COLUMN public.crm_quotes.buyer_room_url IS
  'Canonical signed buyer quote-room URL generated or reused during quote issuance.';
