import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarStatus } from '../src/lib/calendar-status.ts';

test('calendar settings distinguish provider selection, configured accounts and unknown state', () => {
  const row = { provider: 'google_calendar', status: 'active' };
  assert.equal(calendarStatus({ ...row, connect_binding_ref: null }), 'Not connected');
  assert.equal(calendarStatus({ ...row, provider: 'm365_calendar', connect_binding_ref: null }), 'Not connected');
  assert.equal(calendarStatus(row), 'Connection not verified');
  const configured = { ...row, connect_binding_ref: 'connect:synthetic/calendar' };
  assert.equal(calendarStatus(configured), 'Account configured');
  assert.equal(calendarStatus({ ...configured, provider: 'local' }), 'Check calendar connection');
  assert.equal(calendarStatus({ ...configured, status: 'revoked' }), 'Disconnected');
  assert.equal(calendarStatus({ ...configured, status: 'paused' }), 'Paused');
});
