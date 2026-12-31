SET LOCAL lock_timeout = '5s';

ALTER TABLE public.crm_activities ADD COLUMN helpdesk_ticket_json jsonb;

COMMENT ON COLUMN public.crm_activities.helpdesk_ticket_json IS
  'Helpdesk ticket_id, priority and status at sync time. NULL for legacy or other activities.';
