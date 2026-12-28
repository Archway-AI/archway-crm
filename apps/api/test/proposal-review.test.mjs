import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replyApproval } from '../dist/proposal-review.js';

test('review retries identify the exact message, including subject edits and recipient', () => {
  const request = (subject, text, recipient = 'buyer@example.test') =>
    replyApproval('org', 'proposal', recipient, subject, text);
  const first = request('Delivery', 'Friday');
  assert.equal(first.input.reply_text, 'Friday');
  assert.equal(first.input.reply_subject, 'Delivery');
  assert.deepEqual(first, request('Delivery', 'Friday'));
  for (const changed of [request('Timing', 'Friday'), request('Delivery', 'Monday'),
    request('Delivery', 'Friday', 'other@example.test')]) {
    assert.notEqual(changed.idempotencyKey, first.idempotencyKey);
  }
});
