import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { proposalReview } from '../src/proposal-review.ts';

const proposal = { orgId: 'org', proposalId: 'proposal', kind: 'inbound', intent: 'follow_up' };
const reply = { recipient: 'buyer@example.test', sender: 'rep@example.test', personId: 'buyer', subject: 'Delivery', text: 'Friday' };

test('the approval key stays compatible with existing retries and binds the reviewed delivery', () => {
  const request = (changes = {}) => proposalReview({ ...proposal, reply: { ...reply, ...changes } });
  const first = request();
  const content = createHash('sha256').update(JSON.stringify(['Delivery', 'Friday'])).digest('hex');
  const input = {
    proposal_id: 'proposal', kind: 'inbound', intent: 'follow_up', recipient_email: 'buyer@example.test',
    person_id: 'buyer', sender_email: 'rep@example.test', content_sha256: content,
  };
  const previous = 'crm_prop_decide_org_' + createHash('sha256').update(JSON.stringify(input)).digest('hex');
  assert.deepEqual(first, { input, idempotencyKey: previous });
  assert.deepEqual(first, request());
  for (const edit of [
    { subject: 'Timing' }, { text: 'Monday' }, { recipient: 'other@example.test' },
    { sender: 'another@example.test' }, { personId: 'other' },
  ]) {
    assert.notEqual(request(edit).idempotencyKey, first.idempotencyKey);
  }
});

test('review-only actions retain their separate scope and carry no delivery data', () => {
  const first = proposalReview(proposal);
  assert.deepEqual(first.input, { proposal_id: 'proposal', kind: 'inbound', intent: 'follow_up' });
  for (const change of [{ orgId: 'other' }, { proposalId: 'second' }, { reply }]) {
    assert.notEqual(proposalReview({ ...proposal, ...change }).idempotencyKey, first.idempotencyKey);
  }
});
