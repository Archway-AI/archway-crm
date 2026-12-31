import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enrollmentKey, enrollmentOutcome, sequenceAdvanceHold } from '../src/lib/delivery.ts';

test('advance and resend need the enrolled sender, an active run and a known next step', () => {
  const sender = 'sender@example.test';
  const step = { requires_approval: false };
  for (const missing of [undefined, '', '   ']) {
    assert.match(sequenceAdvanceHold('active', missing, step), /Sender unknown/);
  }
  assert.match(sequenceAdvanceHold('active', sender, undefined), /Next step unavailable/);
  for (const status of ['paused', 'completed', 'stopped_reply', 'cancelled']) {
    assert.match(sequenceAdvanceHold(status, sender, step), /not active/);
  }
  assert.equal(sequenceAdvanceHold('active', sender, step), null);
});

test('advance does not grant approval for a held email', () => {
  assert.match(sequenceAdvanceHold('active', 'sender@example.test', { requires_approval: true }), /Waiting for approval/);
});

test('only a confirmed run or clear rejection settles automatic enrollment', () => {
  assert.equal(enrollmentOutcome(201, { ok: true, run: { id: 'run' } }).kind, 'confirmed');
  const error = { message: 'Sending is locked.' };
  for (const status of [400, 401, 403, 404, 409, 422, 429]) {
    assert.deepEqual(enrollmentOutcome(status, { error }), { kind: 'rejected', message: error.message });
  }
  for (const [status, reply] of [
    [200, null], [201, { ok: true }], [201, { ok: true, run: { id: '  ' } }],
    [201, { ok: true, run: { id: 3 } }], [403, { error: { message: {} } }],
    [409, { error, run: { id: 'run' } }], [408, { error }], [429, null], [500, { error }],
  ]) {
    assert.equal(enrollmentOutcome(status, reply).kind, 'uncertain');
  }
});

test('an unclear enrollment stays with the contact and template regardless of proposal or sender', () => {
  const held = new Set([enrollmentKey('contact1', 'welcome')]);
  assert.ok(held.has(enrollmentKey('contact1', ' welcome ')));
  assert.ok(!held.has(enrollmentKey('contact2', 'welcome')));
  assert.ok(!held.has(enrollmentKey('contact1', 'other')));
});
