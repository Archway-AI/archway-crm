import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookingAvailability, pendingPayment } from '../src/lib/buyer-states.ts';

test('pending checkout after reload warns against a second payment without promising email', () => {
  for (const reference of ['PO:123', 'intent_wire_po_123', 'intent_card_123', 'intent_ach_123', 'intent_commerce_checkout_123', null]) {
    assert.deepEqual(pendingPayment(reference), {
      heading: reference === 'PO:123' ? 'Purchase order recorded.' : 'Payment pending.',
      offline: reference === 'PO:123' || reference === 'intent_wire_po_123',
      guidance: reference === 'PO:123'
        ? 'Payment is not confirmed. Follow the payment terms agreed with the seller.'
        : 'Payment is not confirmed. Check with the seller before submitting another payment request.',
    });
  }
});

test('booking accepts verified hours without claiming a calendar read', () => {
  for (const provider of [null, 'local', 'google_calendar', 'm365_calendar', 'caldav']) {
    const data = { external_calendar_provider: provider, external_calendar_synced: false };
    assert.equal(bookingAvailability({ ...data, working_hours_only: true }), 'working_hours');
    assert.equal(bookingAvailability({ ...data, working_hours_only: false }), 'unavailable');
    assert.equal(bookingAvailability(data), 'unavailable');
  }
});

test('booking distinguishes successful calendar reads from malformed evidence', () => {
  const synced = { external_calendar_provider: 'google_calendar', external_calendar_synced: true };
  assert.equal(bookingAvailability(synced), 'calendar');
  assert.equal(bookingAvailability({ ...synced, working_hours_only: true }), 'unavailable');
  assert.equal(bookingAvailability({ ...synced, external_calendar_synced: 'false' }), 'unavailable');
  assert.equal(bookingAvailability({ ...synced, availability_status: 'unavailable' }), 'unavailable');
  assert.equal(bookingAvailability({ external_calendar_synced: false, working_hours_only: true }), 'unavailable');
  assert.equal(bookingAvailability({}), 'unavailable');
});
