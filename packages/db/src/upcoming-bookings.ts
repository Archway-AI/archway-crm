export const UPCOMING_BOOKINGS_SQL = `
  SELECT id, host_owner_id, guest_email_norm, guest_name, company_name,
         person_id, company_id, deal_id, slot_start_at, slot_end_at, timezone, status, notes
  FROM public.crm_bookings
  WHERE status = 'confirmed' AND slot_end_at > now()
  ORDER BY slot_start_at, id
  LIMIT 20`;
