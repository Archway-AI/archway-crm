import { approvalCard, slackDecision } from '../dist/slack-decision.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { applicationMessage, bookingMessage, quoteMessage } from '../dist/buyer-messages.js';

test('buyer messages distinguish missing prices, zero, acceptance and payment', () => {
  const quote = { title: 'Order', currency: 'USD', version_num: 2, total_cents: null };
  assert.doesNotMatch(quoteMessage(quote).text, /0\.00|https?:/);
  assert.match(quoteMessage({ ...quote, total_cents: 0 }).text, /USD 0\.00/);
  const receipt = quoteMessage({ ...quote, total_cents: 1234 }, 'Alex');
  assert.match(receipt.text, /acceptance of Quote v2 \(USD 12.34\)/);
  assert.doesNotMatch(receipt.text, /paid/i);
});

test('only include supplied handoffs and preserve configured replies', () => {
  const link = 'https://example.test/meeting';
  assert.equal(applicationMessage({ auto_reply_body: 'Custom reply' }, 'Example', 'Alex', link).text, 'Custom reply');
  assert.ok(applicationMessage({}, 'Example', 'Alex', link).text.includes(link));
  assert.match(applicationMessage({}, 'Store', '<Dana>', link).html, /&lt;Dana&gt;.*>Book a time<\/a>/);
  const london = bookingMessage('Alex', 30, '2026-12-23T11:30:00Z', 'Europe/London');
  assert.match(london.text, /Wednesday 23 Dec at 11:30 UK time/);
  const args = ['Alex', 30, '2027-01-08T18:00:00Z', 'America/Chicago'];
  assert.doesNotMatch(bookingMessage(...args).text, /Join link/);
  assert.match(bookingMessage(...args, link).text, /12:00 PM CST/);
  assert.match(bookingMessage(...args, link).html, />Join link<\/a>/);
  assert.equal(bookingMessage(...args, 'javascript:void(0)').html, undefined);
  assert.ok(bookingMessage(...args, link).text.includes(link));
});


test('Slack decisions use the stored outcome and leave only navigation', () => {
  const result = slackDecision({ headline: 'Send quote', status: 'declined', object_slug: 'deal', record_id: 'deal-1' }, 'https://example.test');
  assert.equal(result.replace_original, true);
  assert.equal(result.text, 'Send quote · Declined');
  assert.deepEqual(result.blocks.flatMap(b => b.elements ?? []).map(b => b.url), ['https://example.test/records/deal/deal-1']);
  assert.doesNotMatch(JSON.stringify(result), /crm_proposal_approve|crm_proposal_reject/);
});

test('Slack card keeps the proposal identifier on the actions', () => {
  const card = approvalCard({ id: 'internal-id', headline: 'Quote', rationale: 'Check the price', action_kind: 'send_quote' });
  assert.doesNotMatch(JSON.stringify(card.filter(b => b.type !== 'actions')), /internal-id|send_quote/);
  assert.match(JSON.stringify(card), /Quote needs a decision/);
  assert.equal(card.find(b => b.type === 'actions').elements[0].value, 'internal-id');
});

test('a revision decision does not promise delivery or display private actor identifiers', () => {
  const card = approvalCard({ id:'a', headline:'Spring order', rationale:'Review terms', action_kind:'quote_revision',
    payload_json:{autopilot:'pricing_objection', pricing:{total_cents:0,currency:'USD'},from_email:'alex@example.test'} });
  assert.match(JSON.stringify(card), /Quote needs a decision/);
  assert.match(JSON.stringify(card), /does not send/);
  assert.deepEqual(card.find(b => b.fields).fields.map(field => field.text),
    ['Quote', 'Spring order', 'Amount', '$0', 'Recipient', 'alex@example.test']);
  assert.match(JSON.stringify(card), /Review terms/);
  const decided = slackDecision({ kind:'quote_revision', status:'approved', decided_by:'slack:U123' });
  assert.deepEqual(decided.blocks.find(b => b.fields).fields.map(field => field.text),
    ['Decision', 'Approved', 'By', 'Not known', 'Amount', 'Not known']);
  assert.match(JSON.stringify(decided), /Open CRM to check the confirmed delivery result/);
  assert.doesNotMatch(JSON.stringify(decided), /U123/);
});

test('wholesale forms use the application subject unless configured otherwise', () => {
  const config = { preset: 'wholesale_intake' };
  const meeting = 'https://example.test/call';
  const message = applicationMessage(config, 'Example', 'Dana', meeting);
  assert.equal(message.subject, 'Your wholesale application');
  assert.match(message.html, /text-align:center.*>Book a time</);
  assert.match(bookingMessage('Dana', 30, '2027-01-08T18:00:00Z', 'UTC', meeting).html, /text-align:center.*>Join link</);
  assert.equal(applicationMessage({ ...config, auto_reply_subject: 'Welcome' }, 'Example', 'Dana').subject, 'Welcome');
  assert.equal(applicationMessage({}, 'Example', 'Dana').subject, 'We received your inquiry for Example');
});
