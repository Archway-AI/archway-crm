import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workingHoursOnly } from '../src/booking-hours.ts';

const owner = 'rep-a';
const local = { owner_id: owner, provider: 'local', status: 'active', unbound: true };

test('a resolved host without calendar history still uses default working hours', () => {
  assert.equal(workingHoursOnly(owner, [], null, null), true);
  assert.equal(workingHoursOnly(owner, [], null, 'google_calendar'), false);
  assert.equal(workingHoursOnly(owner, undefined, null, null), false);
  for (const missing of [null, '', ' ']) {
    assert.equal(workingHoursOnly(missing, [], null, null), false);
    assert.equal(workingHoursOnly(missing, [local], local, 'local'), false);
  }
});

test('changing email preserves working hours for the same host with no connected calendars', () => {
  const previous = { ...local, calendar_email: 'old@example.test' };
  for (const provider of ['local', 'google_calendar', 'm365_calendar', 'caldav']) {
    const current = { ...local, provider, calendar_email: 'new@example.test' };
    assert.equal(workingHoursOnly(owner, [current], current, provider), true);
    assert.equal(workingHoursOnly(owner, [previous, current], current, provider), true);
    assert.equal(workingHoursOnly(owner, [current, previous], current, provider), true);
    assert.equal(workingHoursOnly(owner, [{ ...current, unbound: false }], current, provider), false);
    assert.equal(workingHoursOnly(owner, [current], current, null), false);
  }
});

test('an unsafe earlier row cannot be hidden by a new local calendar', () => {
  for (const previous of [
    { ...local, status: 'paused' },
    { ...local, status: 'revoked' },
    { ...local, status: 'disabled' },
    { ...local, provider: 'google_calendar', unbound: false },
    { ...local, unbound: undefined },
    { ...local, provider: 'unknown' },
    { ...local, owner_id: 'rep-b' },
  ]) {
    assert.equal(workingHoursOnly(owner, [previous, local], local, 'local'), false);
  }
});

test('the active owner and provider must agree with calendar history and the calendar read', () => {
  assert.equal(workingHoursOnly(owner, [local], null, null), false);
  assert.equal(workingHoursOnly(owner, [local], { ...local, owner_id: 'rep-b' }, 'local'), false);
  assert.equal(workingHoursOnly(owner, [local], { ...local, provider: 'm365_calendar' }, 'm365_calendar'), false);
  assert.equal(workingHoursOnly(owner, [local], local, 'google_calendar'), false);
});
