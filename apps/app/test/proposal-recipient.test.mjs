import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canEnrollProposal, proposalApprovalBody, proposalRecipient } from '../src/lib/proposal-recipient.ts';

const qualification = {
  kind: 'reply_response',
  intent: 'inbound_lead_qualification',
  object_slug: 'person', record_id: 'person-1',
  person_email: 'buyer@example.test', person_name: 'Riley',
  headline: 'Requested a demo',
  draft_reply_subject: 'Demo options',
  draft_reply_text: 'Would Friday work?',
  payload_json: { form_slug: 'demo', recipient_email: 'Buyer@Example.test', from_name: 'Form intake' },
};

test('review and retry both bind the direct form recipient to the reviewed reply', () => {
  const review = proposalRecipient(qualification);
  assert.deepEqual(review, {
    kind: 'reply', name: 'Riley', recipient: 'buyer@example.test',
    subject: 'Demo options', body: 'Would Friday work?',
  });
  const decision = { decision: 'approve', expected_recipient: 'buyer@example.test' };
  assert.deepEqual(proposalApprovalBody(review), decision);
  const edit = { subject: 'New demo times', body: 'Would Tuesday work?' };
  assert.deepEqual(proposalApprovalBody(review, edit), {
    ...decision, edited_reply_subject: edit.subject, edited_reply_text: edit.body,
  });
  for (const invalid of [{ subject: ' ' }, { subject: 'one\ntwo' }, { body: ' ' }]) {
    assert.equal(proposalApprovalBody(review, { ...edit, ...invalid }), null);
  }
});

test('ordinary replies use the inbound sender and the same fallback subject as the API', () => {
  const reply = {
    ...qualification, intent: 'pricing_question', draft_reply_subject: null,
    payload_json: { from_email: 'Lead@Example.test', from_name: 'Casey' },
  };
  const review = proposalRecipient(reply);
  assert.deepEqual(review, {
    kind: 'reply', recipient: 'lead@example.test', name: 'Casey',
    body: 'Would Friday work?', subject: 'Re: Requested a demo',
  });
  assert.deepEqual(proposalApprovalBody(review), { decision: 'approve', expected_recipient: review.recipient });
  assert.deepEqual(proposalRecipient({
    ...reply, payload_json: { ...reply.payload_json, recipient_email: 'lead@example.test' },
  }), review);
});

test('a stale name from a different contact does not label the direct recipient', () => {
  const review = proposalRecipient({ ...qualification, person_email: 'unknown@example.test' });
  assert.equal(review.name, 'buyer@example.test');
});

test('conflicting, malformed, unlinked and unsendable proposals cannot produce an approval', () => {
  const form = qualification.payload_json;
  for (const invalid of [
    { payload_json: { ...form, from_email: 'other@example.test' } },
    { payload_json: { ...form, from_email: '' } },
    { payload_json: { ...form, recipient_email: 'invalid' } },
    { payload_json: { ...form, form_slug: '  ' } },
    { payload_json: { form_slug: 'demo', from_email: 'buyer@example.test' } },
    { intent: 'pricing_question' },
    { person_id: 'other-person' },
    { object_slug: 'deal', person_id: null },
    { draft_reply_text: '  ' },
    { payload_json: { ...form, simulated: true } },
    { payload_json: { ...form, unsent_draft: true } },
    { intent: 'web_intent_signal' },
    { intent: 'gtm_router_high_lane' },
    { kind: 'opt_out_compliance' },
  ]) {
    const review = proposalRecipient({ ...qualification, ...invalid });
    assert.equal(review.kind, 'blocked', JSON.stringify(invalid));
    assert.equal(proposalApprovalBody(review), null);
    assert.equal(proposalApprovalBody(review, { subject: 'Demo', body: 'Friday?' }), null);
  }
});

test('draft reviews and non-mail actions approve without email fields', () => {
  const draft = {
    kind: 'reply_response', intent: 'stale_deal_rescue',
    risk: 'low', payload_json: { unsent_draft: true },
  };
  assert.equal(proposalRecipient({ ...draft, risk: 'high' }).kind, 'blocked');
  const review = proposalRecipient(draft);
  const action = proposalRecipient({ kind: 'update_record' });
  assert.equal(review.kind, 'review');
  assert.equal(action.kind, 'action');
  for (const result of [review, action]) {
    assert.deepEqual(proposalApprovalBody(result), { decision: 'approve' });
    assert.equal(proposalApprovalBody(result, { subject: 'Demo', body: 'Friday?' }), null);
  }
});

test('automatic sequences require a pending, confirmed proposal for the same contact', () => {
  const ready = { ...qualification, person_id: 'person-1', status: 'pending' };
  assert.equal(canEnrollProposal(ready, false), true);
  assert.equal(canEnrollProposal(ready, true), false);
  for (const overrides of [
    { person_id: null },
    { status: 'declined' },
    { ledger_action_id: 'waiting' },
    { person_email: 'other@example.test' },
    { payload_json: { ...ready.payload_json, simulated: true } },
    { payload_json: { ...ready.payload_json, from_email: 'other@example.test' } },
  ]) {
    assert.equal(canEnrollProposal({ ...ready, ...overrides }, false), false);
  }
});
