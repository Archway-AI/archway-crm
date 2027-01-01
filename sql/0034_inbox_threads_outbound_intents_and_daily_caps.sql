-- Durable mailbox threading metadata (provider_thread_id, rfc_message_id, in_reply_to, subject_metadata),
-- durable outbound mail intent state machine (crm_outbound_mail_intents),
-- and atomic per-mailbox daily send cap counters (crm_mailbox_daily_sends) under FORCE ROW LEVEL SECURITY.

-- 1. Extend public.crm_mailbox_sync_events with durable threading metadata
ALTER TABLE public.crm_mailbox_sync_events
  ADD COLUMN IF NOT EXISTS provider_thread_id text,
  ADD COLUMN IF NOT EXISTS rfc_message_id text,
  ADD COLUMN IF NOT EXISTS in_reply_to text,
  ADD COLUMN IF NOT EXISTS subject_metadata text;

ALTER TABLE public.crm_mailbox_sync_events
  DROP CONSTRAINT IF EXISTS crm_mailbox_sync_events_provider_thread_id_len_check,
  DROP CONSTRAINT IF EXISTS crm_mailbox_sync_events_rfc_message_id_len_check,
  DROP CONSTRAINT IF EXISTS crm_mailbox_sync_events_in_reply_to_len_check,
  DROP CONSTRAINT IF EXISTS crm_mailbox_sync_events_subject_metadata_len_check,
  ADD CONSTRAINT crm_mailbox_sync_events_provider_thread_id_len_check
    CHECK (provider_thread_id IS NULL OR length(provider_thread_id) <= 320),
  ADD CONSTRAINT crm_mailbox_sync_events_rfc_message_id_len_check
    CHECK (rfc_message_id IS NULL OR length(rfc_message_id) <= 512),
  ADD CONSTRAINT crm_mailbox_sync_events_in_reply_to_len_check
    CHECK (in_reply_to IS NULL OR length(in_reply_to) <= 512),
  ADD CONSTRAINT crm_mailbox_sync_events_subject_metadata_len_check
    CHECK (subject_metadata IS NULL OR length(subject_metadata) <= 500);

CREATE INDEX IF NOT EXISTS crm_mailbox_sync_events_thread_idx
  ON public.crm_mailbox_sync_events (org_id, mailbox_id, provider_thread_id, occurred_at DESC)
  WHERE provider_thread_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS crm_mailbox_sync_events_rfc_msg_idx
  ON public.crm_mailbox_sync_events (org_id, mailbox_id, rfc_message_id)
  WHERE rfc_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS crm_mailbox_sync_events_activity_idx
  ON public.crm_mailbox_sync_events (org_id, activity_id, occurred_at DESC, id DESC)
  WHERE activity_id IS NOT NULL;

-- 2. Durable outbound mail intents state machine (97th FORCE RLS table)
CREATE TABLE IF NOT EXISTS public.crm_outbound_mail_intents (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  intent_key text NOT NULL CHECK (length(btrim(intent_key)) BETWEEN 1 AND 256),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'prepared'
    CHECK (state IN ('prepared', 'dispatching', 'provider_accepted', 'completed', 'delivery_uncertain', 'failed')),
  transport_provider text CHECK (transport_provider IS NULL OR length(transport_provider) <= 64),
  mailbox_id uuid,
  recipient_email text NOT NULL CHECK (length(btrim(recipient_email)) BETWEEN 1 AND 320),
  provider_message_id text CHECK (provider_message_id IS NULL OR length(provider_message_id) <= 512),
  activity_id uuid,
  simulated boolean NOT NULL DEFAULT false,
  response_json jsonb,
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, intent_key)
);

CREATE INDEX IF NOT EXISTS crm_outbound_mail_intents_state_idx
  ON public.crm_outbound_mail_intents (org_id, state, updated_at DESC);

ALTER TABLE public.crm_outbound_mail_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_outbound_mail_intents FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_outbound_mail_intents IS
  'Durable outbound email intent state machine preventing duplicate provider sends across post-acceptance local write failures and client retries.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_outbound_mail_intents'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_outbound_mail_intents
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_outbound_mail_intents
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_outbound_mail_intents FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_outbound_mail_intents TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_outbound_mail_intents TO crm_backup;
  END IF;
END $$;

-- 3. Atomic per-mailbox daily send cap reservation counters (98th FORCE RLS table)
CREATE TABLE IF NOT EXISTS public.crm_mailbox_daily_sends (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  mailbox_id uuid NOT NULL,
  send_date_utc date NOT NULL,
  send_count integer NOT NULL DEFAULT 0 CHECK (send_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, mailbox_id, send_date_utc)
);

ALTER TABLE public.crm_mailbox_daily_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_mailbox_daily_sends FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.crm_mailbox_daily_sends IS
  'Atomic per-organization, per-mailbox UTC daily outbound send cap reservation counters shared across concurrent API and worker processes.';

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.crm_mailbox_daily_sends'::regclass
      AND polname = 'tenant_isolation'
  ) THEN
    ALTER POLICY tenant_isolation ON public.crm_mailbox_daily_sends
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  ELSE
    CREATE POLICY tenant_isolation ON public.crm_mailbox_daily_sends
      USING (org_id = (SELECT public.archway_org_id()))
      WITH CHECK (org_id = (SELECT public.archway_org_id()));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_mailbox_daily_sends FROM PUBLIC, crm_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_mailbox_daily_sends TO crm_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_backup') THEN
    GRANT SELECT ON public.crm_mailbox_daily_sends TO crm_backup;
  END IF;
END $$;
