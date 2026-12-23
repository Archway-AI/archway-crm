import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyBuyerReplyIntent } from '../dist/index.js';

describe('@archwayai/crm-workers Buyer Reply-Intent Classifier', () => {
  it('prioritizes unsubscribe_optout above all other cues for zero-lag compliance', () => {
    const res = classifyBuyerReplyIntent({
      fromEmail: 'buyer@acme.com',
      subject: 'Re: Quote v1 pricing',
      bodyText: 'Please unsubscribe and remove me from your list — we are not interested in any discount.',
      dealTitle: 'Acme Q2',
    });
    assert.equal(res.intent, 'unsubscribe_optout');
    assert.equal(res.proposalKind, 'opt_out_compliance');
    assert.equal(res.urgency, 'urgent');
    assert.ok(res.extractedSignals.optOutPhrase);
  });

  it('classifies ready_to_sign with purchase order extraction', () => {
    const res = classifyBuyerReplyIntent({
      fromEmail: 'maya@northstarroasters.com',
      subject: 'Re: Northstar Wholesale Quote',
      bodyText: 'Approved on our end! Here is our PO #PO-2026-912 — please send the quote link so we can e-sign today.',
      dealTitle: 'Northstar Q2 Rollout',
    });
    assert.equal(res.intent, 'ready_to_sign');
    assert.equal(res.proposalKind, 'portal_link_send');
    assert.equal(res.extractedSignals.poNumber, 'PO-2026-912');
    assert.equal(res.risk, 'high');
  });

  it('classifies pricing_objection and extracts discount percentage and Net terms', () => {
    const res = classifyBuyerReplyIntent({
      fromEmail: 'cfo@northstarroasters.com',
      subject: 'Pricing feedback',
      bodyText: 'Can you do a 10% discount and Net-45 payment terms? Current quote is slightly over budget.',
      dealTitle: 'Northstar Q2 Rollout',
    });
    assert.equal(res.intent, 'pricing_objection');
    assert.equal(res.proposalKind, 'quote_revision');
    assert.equal(res.extractedSignals.mentionedDiscountPct, 10);
    assert.equal(res.extractedSignals.netTermsDays, 45);
  });

  it('classifies procurement_handoff and extracts looped-in stakeholder emails', () => {
    const res = classifyBuyerReplyIntent({
      fromEmail: 'maya@northstarroasters.com',
      subject: 'Looping in legal & procurement',
      bodyText: 'Looping in vendorops@northstarroasters.com for our SOC 2 security questionnaire and W-9 onboarding.',
      dealTitle: 'Northstar Q2 Rollout',
    });
    assert.equal(res.intent, 'procurement_handoff');
    assert.equal(res.proposalKind, 'buying_committee_add');
    assert.equal(res.extractedSignals.mentionsSecurityReview, true);
    assert.deepEqual(res.extractedSignals.procurementEmails, ['vendorops@northstarroasters.com']);
  });

  it('classifies timeline_delay cleanly', () => {
    const res = classifyBuyerReplyIntent({
      fromEmail: 'ops@pacific.com',
      subject: 'Re: Rollout timing',
      bodyText: 'We have a brief budget freeze so let us push this back and circle back next quarter.',
      dealTitle: 'Pacific Rollout',
    });
    assert.equal(res.intent, 'timeline_delay');
    assert.equal(res.proposalKind, 'reply_response');
  });
});
