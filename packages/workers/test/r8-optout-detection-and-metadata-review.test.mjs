import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyBuyerReplyIntent,
  prepareMailboxMessage,
  processInboundReplyIntent,
} from '../dist/index.js';

describe('Round 8 P0-4 Finding B: deterministic inbound opt-out classifier', () => {
  const base = { fromEmail: 'buyer@example.test', subject: 'Re: hello' };

  const positiveReplies = [
    // Exact Astra Round 8 counterexamples table
    'Unsubscribe',
    'Please stop emailing me',
    'STOP',
    'STOP.',
    'Please stop sending me emails.',
    'Please do not send me any more emails',
    'Don\u2019t contact me again.',
    // Ordinary variations & standalone directives
    "Don't contact me again.",
    'OPT OUT',
    'OPT-OUT',
    'REMOVE',
    'NO MORE',
    'Please stop.',
    'Stop sending me emails',
    'Stop messaging me',
    'Stop contacting me',
    'Stop reaching out',
    "Don't send me any more emails",
    'Do not email me',
    "Don't email me",
    'Do not contact me',
    'Never contact me',
    'Never email me',
    'Remove me from your list',
    'Take me off your list',
    'Take me off this list',
    'Remove my email',
    'Delete my email',
    'Unsubscribe me',
    'Opt me out',
    'No more emails',
    'Not interested, please stop.',
    'Hi,\n\nSTOP.\n\n--\nSent from my iPhone',
  ];

  for (const bodyText of positiveReplies) {
    it(`classifies ${JSON.stringify(bodyText)} as unsubscribe_optout`, () => {
      const res = classifyBuyerReplyIntent({ ...base, bodyText });
      assert.equal(res.intent, 'unsubscribe_optout');
      assert.equal(res.proposalKind, 'opt_out_compliance');
      assert.ok(res.extractedSignals.optOutPhrase, `Expected optOutPhrase for ${JSON.stringify(bodyText)}`);
    });
  }

  const negativeControls = [
    "Don't stop sending product updates",
    'Don\u2019t stop sending product updates',
    "Don't stop sending me emails",
    'Keep emailing me',
    'Please keep sending updates',
    'Please stop by our booth at the conference.',
    "If you don't email me by Friday we will pick this up Monday.",
    'Please do not unsubscribe me.',
    'I don\u2019t want to opt out.',
    'Can we remove 2 seats from the quote?',
    'Looks great, let us talk tomorrow.\n> To unsubscribe click here\n> STOP',
    'Send the revised proposal.\n---------- Forwarded message ---------\nFrom: marketing@example.test\nUnsubscribe\nSTOP',
    'Happy to proceed.\nOn Mon, Jan 4, 2027 at 10:00 AM\nSales <sales@example.test> wrote:\nPlease stop emailing me',
    'Looks good.\nFrom: sales@example.test\nSent: Monday, Jan 4, 2027\nSubject: Re: Offer\nRemove me from your list',
  ];

  for (const bodyText of negativeControls) {
    it(`does NOT misclassify negative control ${JSON.stringify(bodyText)} as opt-out`, () => {
      const res = classifyBuyerReplyIntent({ ...base, bodyText });
      assert.notEqual(res.intent, 'unsubscribe_optout');
    });
  }

  it('detects subject-line opt-out keywords in subject_and_metadata mode even when body is absent', () => {
    const subjOptOut = prepareMailboxMessage(
      {
        externalMessageId: 'gm_subj_stop_1',
        direction: 'inbound',
        fromEmail: 'buyer@example.test',
        toEmails: ['rep@archway.test'],
        subject: 'Re: STOP',
        bodyText: null,
        bodyAvailable: false,
        bodyOmittedByPrivacyTier: true,
        occurredAt: '2027-01-02T10:00:00Z',
      },
      'subject_and_metadata',
    );
    assert.equal(subjOptOut.explicitOptOut, true);

    const hiddenNeutral = prepareMailboxMessage(
      {
        externalMessageId: 'gm_meta_neutral_1',
        direction: 'inbound',
        fromEmail: 'buyer@example.test',
        toEmails: ['rep@archway.test'],
        subject: 'Re: hello',
        bodyText: null,
        bodyAvailable: false,
        bodyOmittedByPrivacyTier: true,
        occurredAt: '2027-01-02T10:00:00Z',
      },
      'subject_and_metadata',
    );
    assert.equal(hiddenNeutral.explicitOptOut, undefined);
    assert.equal(hiddenNeutral.bodyAvailable, false);
    assert.equal(hiddenNeutral.bodyOmittedByPrivacyTier, true);

    // Truncated snippet/bodyPreview in subject_and_metadata: explicit opt-out inside visible preview
    // still suppresses immediately, while a neutral preview keeps bodyAvailable=false / bodyOmittedByPrivacyTier=true.
    const snippetOptOut = prepareMailboxMessage(
      {
        externalMessageId: 'gm_snip_optout_1',
        direction: 'inbound',
        fromEmail: 'buyer@example.test',
        toEmails: ['rep@archway.test'],
        subject: 'Re: hello',
        bodyText: 'Thanks, please unsubscribe me from future emails.',
        bodyAvailable: false,
        bodyOmittedByPrivacyTier: true,
        occurredAt: '2027-01-02T10:00:00Z',
      },
      'subject_and_metadata',
    );
    assert.equal(snippetOptOut.explicitOptOut, true);

    const snippetNeutral = prepareMailboxMessage(
      {
        externalMessageId: 'gm_snip_neutral_1',
        direction: 'inbound',
        fromEmail: 'buyer@example.test',
        toEmails: ['rep@archway.test'],
        subject: 'Re: hello',
        bodyText: 'Thanks for reaching out, quick question about...',
        bodyAvailable: false,
        bodyOmittedByPrivacyTier: true,
        occurredAt: '2027-01-02T10:00:00Z',
      },
      'subject_and_metadata',
    );
    assert.equal(snippetNeutral.explicitOptOut, undefined);
    assert.equal(snippetNeutral.bodyAvailable, false);
    assert.equal(snippetNeutral.bodyOmittedByPrivacyTier, true);
  });

  it('emits crm_inbound_reply_metadata_review_required and skips LLM when privacy mode hides inbound body', async () => {
    const personId = '01955555-0000-7000-8000-000000000001';
    const proposalId = '01955555-0000-7000-8000-000000000099';
    let aiCalled = false;
    const events = [];
    const mockClient = {
      release() {},
      async query(sql) {
        const text = String(sql).replace(/\s+/g, ' ').trim();
        if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
        if (text.includes('jsonb_build_object') && text.includes('crm_people')) {
          return {
            rows: [{ payload: { person: { id: personId }, deal: null, matched_person_ids: [personId] } }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const out = await processInboundReplyIntent(
      {
        pool: { connect: async () => mockClient },
        repo: {
          async getRecord(_ctx, slug, id) {
            return { record: { id, object_slug: slug } };
          },
        },
        ai: {
          provider: 'gemini',
          model: 'gemini-test',
          configured: true,
          async completeJson() {
            aiCalled = true;
            throw new Error('AI must not run on hidden metadata-only reply');
          },
        },
        onEvent: async (_orgId, name, payload) => {
          events.push({ name, payload });
        },
      },
      { orgId: 'org_r8_meta', actorId: 'usr_admin', actorKind: 'person', sourceKind: 'sync', role: 'admin' },
      {
        fromEmail: 'buyer@example.test',
        subject: 'Re: hello',
        bodyText: '',
        externalMessageId: 'gm_hidden_1',
      },
      {
        mailboxEvent: {
          tier: 'subject_and_metadata',
          personId,
          bodyAvailable: false,
          bodyOmittedByPrivacyTier: true,
          metadataReviewRequired: true,
          metadataReviewProposalId: proposalId,
          pausedCadenceIds: ['01955555-0000-7000-8000-000000000055'],
        },
      },
    );

    assert.equal(aiCalled, false);
    assert.equal(out.classification.proposalKind, 'opt_out_compliance');
    assert.equal(out.proposal?.id, proposalId);
    assert.equal(out.proposal?.intent, 'metadata_only_reply_requires_review');
    assert.equal(events.length, 1);
    assert.equal(events[0].name, 'crm_inbound_reply_metadata_review_required');
    assert.equal(events[0].payload.reason, 'metadata_only_reply_requires_review');
    assert.equal(events[0].payload.body_available, false);
    assert.equal(events[0].payload.body_omitted_by_privacy_tier, true);
    assert.equal(events[0].payload.paused_cadences, 1);
  });
});
