export const UPCOMING_BOOKINGS_SQL = `
  SELECT b.id, b.host_owner_id, b.guest_email_norm, b.guest_name, b.company_name,
         b.person_id, b.company_id, b.deal_id, b.slot_start_at, b.slot_end_at, b.timezone, b.status, b.notes,
         d.owner_id AS deal_owner_id
  FROM public.crm_bookings b
  LEFT JOIN public.crm_deals d ON d.org_id = b.org_id AND d.id = b.deal_id
  WHERE b.status = 'confirmed' AND b.slot_end_at > now()
  ORDER BY b.slot_start_at, b.id
  LIMIT 20`;
