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

export type BookingSubmitOutcome =
  | 'booked'
  | 'booking_reserved_pending'
  | 'expired'
  | 'slot_taken'
  | 'calendar_unavailable'
  | 'unconfirmed'
  | 'error';

export function bookingSubmitOutcome(
  status: number,
  data: { ok?: boolean; delivery_pending?: boolean; error?: { code?: string } } | null | undefined,
): BookingSubmitOutcome {
  const code = data?.error?.code;
  if (status >= 200 && status < 300 && data?.ok === true) {
    return data.delivery_pending === true ? 'booking_reserved_pending' : 'booked';
  }
  if (code === 'INVALID_PORTAL_TOKEN' || code === 'PORTAL_TOKEN_INVALID') return 'expired';
  if (status === 409) return 'slot_taken';
  if (status === 503 && code === 'CALENDAR_AVAILABILITY_UNAVAILABLE') return 'calendar_unavailable';
  if (status >= 500 || (status >= 200 && status < 300)) return 'unconfirmed';
  return 'error';
}

export type QuotePortalSigningMode =
  | 'signable'
  | 'draft_preview'
  | 'pending_approval_preview'
  | 'expired'
  | 'superseded'
  | 'accepted';

export interface QuotePortalSigningState {
  canSign: boolean;
  mode: QuotePortalSigningMode;
  readOnlyBanner: { heading: string; detail: string } | null;
}

/**
 * Single explicit quote lifecycle rule for the public buyer portal:
 * ONLY issued quotes (`status === 'sent'`) that have not expired may be signed.
 * Draft and pending-approval quotes render strictly as read-only previews with zero signature form.
 */
export function quotePortalSigningState(
  quote: { status?: string | null; expires_at?: string | null },
  opts: { nowMs?: number; isPreview?: boolean } = {},
): QuotePortalSigningState {
  const status = String(quote.status ?? '').trim().toLowerCase();
  if (status === 'accepted') {
    return { canSign: false, mode: 'accepted', readOnlyBanner: null };
  }
  if (status === 'draft') {
    return {
      canSign: false,
      mode: 'draft_preview',
      readOnlyBanner: {
        heading: 'Draft preview',
        detail: 'Draft preview — not yet issued for signature. Contact the seller to issue this quote before signing.',
      },
    };
  }
  if (status === 'pending_approval') {
    return {
      canSign: false,
      mode: 'pending_approval_preview',
      readOnlyBanner: {
        heading: 'Pending internal approval',
        detail: 'Pending internal approval — not yet issued for signature. You will receive an issued link once approved.',
      },
    };
  }
  if (status === 'expired') {
    return {
      canSign: false,
      mode: 'expired',
      readOnlyBanner: {
        heading: 'Quote expired',
        detail: 'This quote has expired and can no longer be signed. Contact the seller for an updated version.',
      },
    };
  }
  if (status === 'sent') {
    const expiresAtMs = quote.expires_at ? Date.parse(quote.expires_at) : NaN;
    const nowMs = opts.nowMs ?? Date.now();
    if (!opts.isPreview && Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) {
      return {
        canSign: false,
        mode: 'expired',
        readOnlyBanner: {
          heading: 'Quote expired',
          detail: 'This quote has expired and can no longer be signed. Contact the seller for an updated version.',
        },
      };
    }
    return { canSign: true, mode: 'signable', readOnlyBanner: null };
  }
  return {
    canSign: false,
    mode: 'superseded',
    readOnlyBanner: {
      heading: 'Quote no longer active',
      detail: 'This quote version is no longer open for signature. Contact the seller for the latest version.',
    },
  };
}
