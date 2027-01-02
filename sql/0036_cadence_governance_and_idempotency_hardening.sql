-- Archway CRM migration 0036:
-- 1. Extend public.crm_agent_proposals kind check to include 'cadence_send' and enforce
--    a unique partial index preventing duplicate pending cadence_send proposals per (org_id, cadence_run_id, step_index).
-- 2. Persist origin_actor_type ('human' | 'agent' | 'system') on public.crm_cadence_runs
--    so agent-originated cadence enrollments are durably governed server-side.
-- 3. Add durable rest_idempotency_key linkage columns and partial indexes on
--    public.crm_quotes, public.crm_bookings, and public.crm_import_manifests to close
--    the REST idempotency crash-interruption window before reclaiming stale in_progress rows.

-- 1. Cadence send proposals & deduplication guard
ALTER TABLE public.crm_agent_proposals
  DROP CONSTRAINT IF EXISTS crm_agent_proposals_kind_check,
  ADD CONSTRAINT crm_agent_proposals_kind_check
    CHECK (kind = ANY (ARRAY[
      'reply_response'::text,
      'quote_revision'::text,
      'stage_move'::text,
      'buying_committee_add'::text,
      'opt_out_compliance'::text,
      'portal_link_send'::text,
      'cadence_send'::text
    ]));

CREATE UNIQUE INDEX IF NOT EXISTS crm_agent_proposals_pending_cadence_step_uidx
  ON public.crm_agent_proposals (
    org_id,
    (payload_json->>'cadence_run_id'),
    (((payload_json->>'step_index')::integer))
  )
  WHERE kind = 'cadence_send' AND status = 'pending';

-- 2. Durable cadence enrollment origin actor tracking
ALTER TABLE public.crm_cadence_runs
  ADD COLUMN IF NOT EXISTS origin_actor_type text NOT NULL DEFAULT 'human';

ALTER TABLE public.crm_cadence_runs
  DROP CONSTRAINT IF EXISTS crm_cadence_runs_origin_actor_type_check,
  ADD CONSTRAINT crm_cadence_runs_origin_actor_type_check
    CHECK (origin_actor_type IN ('human', 'agent', 'system'));

-- 3. Durable REST idempotency linkage on critical side-effect tables
ALTER TABLE public.crm_quotes
  ADD COLUMN IF NOT EXISTS rest_idempotency_key text;

ALTER TABLE public.crm_quotes
  DROP CONSTRAINT IF EXISTS crm_quotes_rest_idempotency_key_len_check,
  ADD CONSTRAINT crm_quotes_rest_idempotency_key_len_check
    CHECK (rest_idempotency_key IS NULL OR length(rest_idempotency_key) BETWEEN 1 AND 128);

CREATE INDEX IF NOT EXISTS crm_quotes_org_rest_idempotency_key_idx
  ON public.crm_quotes (org_id, rest_idempotency_key)
  WHERE rest_idempotency_key IS NOT NULL;

ALTER TABLE public.crm_bookings
  ADD COLUMN IF NOT EXISTS rest_idempotency_key text;

ALTER TABLE public.crm_bookings
  DROP CONSTRAINT IF EXISTS crm_bookings_rest_idempotency_key_len_check,
  ADD CONSTRAINT crm_bookings_rest_idempotency_key_len_check
    CHECK (rest_idempotency_key IS NULL OR length(rest_idempotency_key) BETWEEN 1 AND 128);

CREATE INDEX IF NOT EXISTS crm_bookings_org_rest_idempotency_key_idx
  ON public.crm_bookings (org_id, rest_idempotency_key)
  WHERE rest_idempotency_key IS NOT NULL;

ALTER TABLE public.crm_import_manifests
  ADD COLUMN IF NOT EXISTS rest_idempotency_key text;

ALTER TABLE public.crm_import_manifests
  DROP CONSTRAINT IF EXISTS crm_import_manifests_rest_idempotency_key_len_check,
  ADD CONSTRAINT crm_import_manifests_rest_idempotency_key_len_check
    CHECK (rest_idempotency_key IS NULL OR length(rest_idempotency_key) BETWEEN 1 AND 128);

CREATE INDEX IF NOT EXISTS crm_import_manifests_org_rest_idempotency_key_idx
  ON public.crm_import_manifests (org_id, rest_idempotency_key)
  WHERE rest_idempotency_key IS NOT NULL;
