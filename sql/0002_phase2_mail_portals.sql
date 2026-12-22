-- Archway CRM Phase 2: Lane 1 Rep Mailbox Sync Ledger, Signed Public Portal Tokens & Bookings
-- Every table enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).
-- Zero raw credentials or tokens persisted: only *_ref and *_sha256 hashes.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'crm_mailboxes_org_id_id_key'
  ) THEN
    ALTER TABLE public.crm_mailboxes ADD CONSTRAINT crm_mailboxes_org_id_id_key UNIQUE (org_id, id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.crm_mailbox_sync_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  mailbox_id uuid NOT NULL,
  external_message_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  counterparty_email_norm text NOT NULL,
  person_id uuid,
  company_id uuid,
  activity_id uuid,
  privacy_tier text NOT NULL CHECK (privacy_tier IN ('metadata_only', 'subject_and_metadata', 'full_content')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, mailbox_id, external_message_id),
  FOREIGN KEY (org_id, mailbox_id) REFERENCES public.crm_mailboxes (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS crm_mailbox_sync_daily_idx
  ON public.crm_mailbox_sync_events (org_id, mailbox_id, direction, occurred_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_portal_tokens (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  kind text NOT NULL CHECK (kind IN ('quote_room', 'lead_form', 'booking_link')),
  slug text,
  target_object_slug text,
  target_record_id uuid,
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz,
  revoked_at timestamptz,
  last_accessed_at timestamptz,
  access_count integer NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, token_sha256)
);

CREATE INDEX IF NOT EXISTS crm_portal_tokens_kind_slug_idx
  ON public.crm_portal_tokens (org_id, kind, slug)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.crm_bookings (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  portal_token_id uuid,
  host_owner_id text NOT NULL,
  guest_email_norm text NOT NULL,
  guest_name text NOT NULL,
  company_name text,
  person_id uuid,
  company_id uuid,
  deal_id uuid,
  slot_start_at timestamptz NOT NULL,
  slot_end_at timestamptz NOT NULL CHECK (slot_end_at > slot_start_at),
  timezone text NOT NULL DEFAULT 'UTC',
  status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled', 'rescheduled')),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, portal_token_id) REFERENCES public.crm_portal_tokens (org_id, id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS crm_bookings_host_slot_idx
  ON public.crm_bookings (org_id, host_owner_id, slot_start_at ASC);

-- Fail-closed FORCE ROW LEVEL SECURITY on all Phase 2 tables
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'crm_mailbox_sync_events',
    'crm_portal_tokens',
    'crm_bookings'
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
