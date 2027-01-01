// Checkout intent addresses are internal placeholders. They are not buyer payment links.
export function pendingPayment(reference: string | null) {
  const purchaseOrder = reference?.startsWith('PO:') === true;
  return {
    offline: purchaseOrder || reference?.startsWith('intent_wire_po_') === true,
    heading: purchaseOrder ? 'Purchase order recorded.' : 'Payment pending.',
    guidance: purchaseOrder
      ? 'Payment is not confirmed. Follow the payment terms agreed with the seller.'
      : 'Payment is not confirmed. Check with the seller before submitting another payment request.',
  };
}

export function bookingAvailability(data: {
  availability_status?: 'verified' | 'local_only' | 'unavailable';
  external_calendar_provider?: string | null;
  external_calendar_synced?: boolean;
  working_hours_only?: boolean;
}) {
  if (data.availability_status === 'unavailable') return 'unavailable';
  const provider = data.external_calendar_provider;
  const external = provider === 'google_calendar' || provider === 'm365_calendar' || provider === 'caldav';
  if (data.external_calendar_synced === true && external && data.working_hours_only !== true) return 'calendar';
  if (data.external_calendar_synced === false && data.working_hours_only === true &&
      (provider === null || provider === 'local' || external)) return 'working_hours';
  return 'unavailable';
}
