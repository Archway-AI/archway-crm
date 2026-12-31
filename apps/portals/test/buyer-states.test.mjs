import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookingAvailability, bookingChoice, pendingPayment } from '../src/lib/buyer-states.ts';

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
  assert.equal(bookingAvailability({ external_calendar_synced: false, working_hours_only: true }), 'unavailable');
  assert.equal(bookingAvailability({}), 'unavailable');
});

test('selected times retain the calendar date and zone without inventing a missing zone', () => {
  assert.equal(bookingChoice('Wednesday 23 Dec', '11:30', 'UK time'), '23 Dec, 11:30 UK time');
  assert.equal(bookingChoice('Tuesday 29 Dec', '09:30', 'UK time'), '29 Dec, 9:30 UK time');
  assert.equal(bookingChoice('Wed 23 Dec', '10:00 AM EST'), 'Wed 23 Dec, 10:00 AM EST');
});

test('a server slot keeps its single zone through daylight saving and offset changes', () => {
  for (const [zone, label] of [
    ['Europe/London', 'UK time'],
    ['America/New_York', 'Eastern time'],
    ['Asia/Kolkata', 'Asia/Kolkata'],
  ]) {
    const format = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: zone,
    });
    for (const month of ['06', '12']) {
      const time = format.format(new Date(`2026-${month}-23T11:30:00Z`));
      const day = month === '06' ? '23 Jun' : '23 Dec';
      assert.equal(bookingChoice(day, time, label), day + ', ' + time);
    }
  }
  assert.equal(bookingChoice('23 Dec', '11:30 AM', 'UK time'), '23 Dec, 11:30 AM UK time');
});
