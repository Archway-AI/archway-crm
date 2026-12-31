import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyBuyerReplyIntent, classifyBuyerReplyWithAi } from '../dist/index.js';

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

  it('enforces compliance opt-out BEFORE calling any LLM even if an LLM is configured', async () => {
    let llmCalled = false;
    const mockAi = {
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      configured: true,
      completeJson: async () => {
        llmCalled = true;
        return { provider: 'gemini', model: 'gemini-2.5-flash', latencyMs: 5, json: { intent: 'general_question' } };
      },
    };
    const out = await classifyBuyerReplyWithAi(mockAi, {
      fromEmail: 'optout@acme.com',
      subject: 'Stop',
      bodyText: 'Please unsubscribe me immediately.',
    });
    assert.equal(llmCalled, false);
    assert.equal(out.classification.intent, 'unsubscribe_optout');
    assert.equal(out.aiMeta.usedLlm, false);
  });

  it('uses LLM classification when configured and falls back cleanly on gateway failure', async () => {
    const okAi = {
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      configured: true,
      completeJson: async () => ({
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        latencyMs: 42,
        json: {
          intent: 'ready_to_sign',
          confidenceBps: 9600,
          headline: 'CFO gave green light — send Quote Room',
          rationale: 'Buyer confirmed final internal approval and asked for execution docs.',
          draftReplySubject: 'Re: Rollout Agreement',
          draftReplyText: 'Sending your Quote Room link right now!',
        },
      }),
    };
    const llmOut = await classifyBuyerReplyWithAi(okAi, {
      fromEmail: 'maya@northstar.io',
      subject: 'Rollout Agreement',
      bodyText: 'Our CFO gave the green light this morning, what is the quickest way to formalize?',
      dealTitle: 'Northstar Q2',
    });
    assert.equal(llmOut.aiMeta.usedLlm, true);
    assert.equal(llmOut.aiMeta.provider, 'gemini');
    assert.equal(llmOut.classification.intent, 'ready_to_sign');
    assert.equal(llmOut.classification.risk, 'high');
    assert.equal(llmOut.classification.headline, 'CFO gave green light — send Quote Room');

    const failingAi = {
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      configured: true,
      completeJson: async () => {
        throw new Error('503 upstream timeout');
      },
    };
    const fallbackOut = await classifyBuyerReplyWithAi(failingAi, {
      fromEmail: 'cfo@northstar.io',
      subject: 'Pricing',
      bodyText: 'Can you give a 10% discount and Net-45 terms?',
    });
    assert.equal(fallbackOut.aiMeta.usedLlm, false);
    assert.equal(fallbackOut.aiMeta.provider, 'deterministic');
    assert.match(fallbackOut.aiMeta.fallbackReason ?? '', /503/);
    assert.equal(fallbackOut.classification.intent, 'pricing_objection');
  });
});

describe('Buyer instructions versus quoted history', () => {
  const input = { fromEmail: 'buyer@example.com', subject: 'Re: Offer' };
  for (const bodyText of [
    'Please send the quote.\n> To unsubscribe click here',
    'Send terms.\nOn Tuesday, Sales wrote:\nPlease unsubscribe',
    'Send terms.\n-----Original Message-----\nRemove me',
    'Please do not unsubscribe me.',
    'I don’t want to opt out.',
    'Please send a quote.\nTo unsubscribe click here',
    'The unsubscribe link is broken.',
    'I no longer want to unsubscribe.',
    'I changed my mind about opting out.',
    'Click here to unsubscribe.',
  ]) {
    it('leaves consent alone for ' + JSON.stringify(bodyText), () => {
      assert.notEqual(classifyBuyerReplyIntent({ ...input, bodyText }).intent, 'unsubscribe_optout');
    });
  }
  for (const bodyText of ['Unsubscribe', 'I am writing to unsubscribe.', 'Please opt out', 'No thanks, remove me from your list.',
    'Do not contact me.\n> Please send a quote.', 'Please stop emailing me', 'Could you take me off this list?']) {
    it('recognizes ' + JSON.stringify(bodyText), () => {
      assert.equal(classifyBuyerReplyIntent({ ...input, bodyText }).intent, 'unsubscribe_optout');
    });
  }
  it('does not allow a model to infer withdrawal from a quoted footer', async () => {
    const ai = { completeJson: async () => ({ json: { intent: 'unsubscribe_optout' } }) };
    const result = await classifyBuyerReplyWithAi(ai, { ...input, bodyText: 'Send quote.\n> Unsubscribe' });
    assert.notEqual(result.classification.intent, 'unsubscribe_optout');
    assert.equal(result.aiMeta.usedLlm, false);
  });
});
