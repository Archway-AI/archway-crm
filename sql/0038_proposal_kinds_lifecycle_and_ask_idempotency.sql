-- Archway CRM migration 0038:
-- 1. Extend public.crm_agent_proposals kind check to include 'create_task' and 'log_note'
--    so Ask agent proposals queue concrete executable domain actions instead of falling back to reply_response.
-- 2. Extend public.crm_agent_proposals status check to include 'executing', 'failed',
--    and 'delivery_uncertain' to enforce an explicit execution lifecycle.
-- 3. Add partial unique index crm_agent_proposals_ask_action_uidx enforcing database-level
--    idempotency for queueing the same (org_id, ask_session_id, ask_action_id) twice.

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
      'cadence_send'::text,
      'create_task'::text,
      'log_note'::text
    ]));

ALTER TABLE public.crm_agent_proposals
  DROP CONSTRAINT IF EXISTS crm_agent_proposals_status_check,
  ADD CONSTRAINT crm_agent_proposals_status_check
    CHECK (status = ANY (ARRAY[
      'pending'::text,
      'approved'::text,
      'executing'::text,
      'declined'::text,
      'executed'::text,
      'failed'::text,
      'delivery_uncertain'::text,
      'expired'::text
    ]));

-- Disambiguate any pre-existing duplicate Ask proposals for the same
-- (org_id, ask_session_id, ask_action_id) before enforcing the partial unique index,
-- keeping the highest-priority / earliest row intact and preserving the original
-- key under deduped_ask_action_id on redundant duplicate rows.
WITH ranked AS (
  SELECT id,
         payload_json->>'ask_action_id' AS orig_ask_action_id,
         ROW_NUMBER() OVER (
           PARTITION BY org_id, payload_json->>'ask_session_id', payload_json->>'ask_action_id'
           ORDER BY
             CASE status
               WHEN 'executed' THEN 1
               WHEN 'executing' THEN 2
               WHEN 'approved' THEN 3
               WHEN 'pending' THEN 4
               WHEN 'delivery_uncertain' THEN 5
               WHEN 'failed' THEN 6
               WHEN 'declined' THEN 7
               ELSE 8
             END ASC,
             created_at ASC,
             id ASC
         ) AS rn
  FROM public.crm_agent_proposals
  WHERE payload_json->>'ask_session_id' IS NOT NULL
    AND payload_json->>'ask_action_id' IS NOT NULL
)
UPDATE public.crm_agent_proposals p
SET payload_json = (p.payload_json - 'ask_action_id')
                   || jsonb_build_object('deduped_ask_action_id', r.orig_ask_action_id),
    updated_at = now()
FROM ranked r
WHERE p.id = r.id
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS crm_agent_proposals_ask_action_uidx
  ON public.crm_agent_proposals (
    org_id,
    (payload_json->>'ask_session_id'),
    (payload_json->>'ask_action_id')
  )
  WHERE payload_json->>'ask_session_id' IS NOT NULL
    AND payload_json->>'ask_action_id' IS NOT NULL;
