import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sequenceAdvanceHold } from '../src/lib/delivery.ts';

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
