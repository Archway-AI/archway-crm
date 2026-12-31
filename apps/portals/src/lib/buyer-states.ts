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
  external_calendar_provider?: string | null;
  external_calendar_synced?: boolean;
  working_hours_only?: boolean;
}) {
  const provider = data.external_calendar_provider;
  const external = provider === 'google_calendar' || provider === 'm365_calendar' || provider === 'caldav';
  if (data.external_calendar_synced === true && external && data.working_hours_only !== true) return 'calendar';
  if (data.external_calendar_synced === false && data.working_hours_only === true &&
      (provider === null || provider === 'local' || external)) return 'working_hours';
  return 'unavailable';
}

/** Keep the slot in the calendar's zone regardless of the invitation preference. */
export function bookingChoice(day: string, time: string, calendarLabel?: string) {
  const date = day.replace(/^[a-z]+day /i, '');
  const choice = date + ', ' + time.replace(/^0(?=\d:)/, '');
  // Server labels already carry the calendar abbreviation or a GMT offset.
  const includesZone = /\s[A-Z]{3,5}(?:[+-]\d{1,2}(?::\d{2})?)?$/.test(time);
  return calendarLabel && !includesZone ? choice + ' ' + calendarLabel : choice;
}
