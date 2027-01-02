import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripHtmlToPlainText } from '@archwayai/crm-mail';
import {
  classifyBuyerReplyIntent,
  classifyBuyerReplyWithAi,
  prepareMailboxMessage,
} from '../dist/index.js';

describe('Wave 17B P0-3A: Astra 6.3 Round 13 5-case reply opt-out matrix across all mail clients', () => {
  const base = { fromEmail: 'buyer@acme.example', subject: 'Re: Intro' };

  const positiveQuotedPayloads = [
    {
      label: 'Outlook/M365 blockquote HTML',
      raw: '<p>Yes, send the contract.</p><blockquote><p>Here is an intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</p></blockquote>',
      isHtml: true,
    },
    {
      label: 'Outlook/M365 #appendonsend + #divRplyFwdMsg HTML',
      raw: '<div>Yes, send the contract.</div><div id="appendonsend"></div><hr><div id="divRplyFwdMsg">From: Rep<br>Sent: Mon</div><div><p>Here is an intro</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</p></div>',
      isHtml: true,
    },
    {
      label: 'Gmail .gmail_quote HTML',
      raw: '<div dir="ltr">Yes, send the contract.</div><div class="gmail_quote"><div class="gmail_attr">On Mon, Rep wrote:</div><blockquote class="gmail_quote"><p>Intro</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</p></blockquote></div>',
      isHtml: true,
    },
    {
      label: 'Apple Mail blockquote[type="cite"] HTML',
      raw: '<div>Yes, send the contract.</div><div>On Jan 1, 2027, Rep wrote:</div><blockquote type="cite"><div>Intro</div><div>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</div></blockquote>',
      isHtml: true,
    },
    {
      label: 'Plain text with > quote & footer',
      raw: 'Yes, send the contract.\n\nOn Mon, Jan 1, 2027 Rep wrote:\n> Here is an intro\n> ---\n> Unsubscribe: https://crm.example/v1/public/unsubscribe/example',
      isHtml: false,
    },
    {
      label: 'Plain text with --- Archway unsubscribe footer',
      raw: 'Yes, send the contract.\n\n---\nUnsubscribe: https://crm.example/v1/public/unsubscribe/example',
      isHtml: false,
    },
  ];

  for (const variant of positiveQuotedPayloads) {
    it(`Matrix Case 1 (${variant.label}): positive reply + quoted unsubscribe footer -> ready_to_sign, explicitOptOut=false`, () => {
      const bodyVariants = variant.isHtml ? [variant.raw, stripHtmlToPlainText(variant.raw)] : [variant.raw];
      for (const bodyText of bodyVariants) {
        const prepared = prepareMailboxMessage(
          {
            externalMessageId: 'msg_case1',
            direction: 'inbound',
            fromEmail: base.fromEmail,
            toEmails: ['rep@archway.example'],
            subject: base.subject,
            bodyText,
            bodyAvailable: true,
            bodyOmittedByPrivacyTier: false,
            occurredAt: '2027-01-02T10:00:00Z',
          },
          'full_content',
        );
        assert.notEqual(prepared.explicitOptOut, true);
        assert.notEqual(prepared.complianceReviewRequired, true);

        const classified = classifyBuyerReplyIntent({ ...base, bodyText });
        assert.equal(classified.intent, 'ready_to_sign');
        assert.notEqual(classified.requiresComplianceReview, true);
      }
    });
  }

  it('Matrix Case 2: "Please unsubscribe me" -> immediately suppressed (explicitOptOut=true, intent=unsubscribe_optout)', () => {
    const bodyText = stripHtmlToPlainText(
      '<p>Please unsubscribe me</p><blockquote><p>Original intro</p></blockquote>',
    );
    const prepared = prepareMailboxMessage(
      {
        externalMessageId: 'msg_case2',
        direction: 'inbound',
        fromEmail: base.fromEmail,
        toEmails: ['rep@archway.example'],
        subject: base.subject,
        bodyText,
        bodyAvailable: true,
        bodyOmittedByPrivacyTier: false,
        occurredAt: '2027-01-02T10:00:00Z',
      },
      'full_content',
    );
    assert.equal(prepared.explicitOptOut, true);
    const classified = classifyBuyerReplyIntent({ ...base, bodyText });
    assert.equal(classified.intent, 'unsubscribe_optout');
  });

  it('Matrix Case 3: "STOP" -> immediately suppressed (explicitOptOut=true, intent=unsubscribe_optout)', () => {
    const prepared = prepareMailboxMessage(
      {
        externalMessageId: 'msg_case3',
        direction: 'inbound',
        fromEmail: base.fromEmail,
        toEmails: ['rep@archway.example'],
        subject: base.subject,
        bodyText: 'STOP',
        bodyAvailable: true,
        bodyOmittedByPrivacyTier: false,
        occurredAt: '2027-01-02T10:00:00Z',
      },
      'full_content',
    );
    assert.equal(prepared.explicitOptOut, true);
    const classified = classifyBuyerReplyIntent({ ...base, bodyText: 'STOP' });
    assert.equal(classified.intent, 'unsubscribe_optout');
  });

  it('Matrix Case 4: "How do I unsubscribe from your product notifications?" -> contextual compliance review (opt_out_review, NOT immediate suppression)', async () => {
    const bodyText = 'How do I unsubscribe from your product notifications?';
    const prepared = prepareMailboxMessage(
      {
        externalMessageId: 'msg_case4',
        direction: 'inbound',
        fromEmail: base.fromEmail,
        toEmails: ['rep@archway.example'],
        subject: base.subject,
        bodyText,
        bodyAvailable: true,
        bodyOmittedByPrivacyTier: false,
        occurredAt: '2027-01-02T10:00:00Z',
      },
      'full_content',
    );
    assert.notEqual(prepared.explicitOptOut, true, 'Contextual question MUST NOT trigger blind immediate suppression');
    assert.equal(prepared.complianceReviewRequired, true);

    const classified = classifyBuyerReplyIntent({ ...base, bodyText });
    assert.notEqual(classified.intent, 'unsubscribe_optout');
    assert.equal(classified.requiresComplianceReview, true);
    assert.equal(classified.proposalKind, 'opt_out_compliance');

    let llmCalled = false;
    const aiOut = await classifyBuyerReplyWithAi(
      {
        provider: 'gemini',
        model: 'gemini-test',
        configured: true,
        async completeJson() {
          llmCalled = true;
          return { provider: 'gemini', model: 'gemini-test', latencyMs: 1, json: { intent: 'general_question' } };
        },
      },
      { ...base, bodyText },
    );
    assert.equal(llmCalled, false, 'LLM must not downgrade contextual compliance review');
    assert.equal(aiOut.classification.requiresComplianceReview, true);
  });

  it('Matrix Case 5: Reply containing ONLY quoted history -> zero opt-out suppression', () => {
    const quotedOnlyCases = [
      '<blockquote><p>Here is an intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</p></blockquote>',
      stripHtmlToPlainText(
        '<blockquote><p>Here is an intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</p></blockquote>',
      ),
      'On Mon, Jan 1, 2027 Rep wrote:\n> Intro\n> ---\n> Unsubscribe: https://crm.example/v1/public/unsubscribe/example',
    ];

    for (const bodyText of quotedOnlyCases) {
      const prepared = prepareMailboxMessage(
        {
          externalMessageId: 'msg_case5',
          direction: 'inbound',
          fromEmail: base.fromEmail,
          toEmails: ['rep@archway.example'],
          subject: base.subject,
          bodyText,
          bodyAvailable: true,
          bodyOmittedByPrivacyTier: false,
          occurredAt: '2027-01-02T10:00:00Z',
        },
        'full_content',
      );
      assert.notEqual(prepared.explicitOptOut, true);
      assert.notEqual(prepared.complianceReviewRequired, true);

      const classified = classifyBuyerReplyIntent({ ...base, bodyText });
      assert.notEqual(classified.intent, 'unsubscribe_optout');
      assert.notEqual(classified.requiresComplianceReview, true);
      assert.match(classified.rationale, /quoted historical content|insufficient newly authored/i);
    }
  });

  it('Bottom-posted and inline layouts across Apple Mail HTML (raw + stripped) and plain text pass ALL 5 matrix cases', () => {
    const buildLayouts = (authored) => {
      const appleBottom =
        `<div>On Jan 1, 2027, Rep wrote:</div>` +
        `<blockquote type="cite"><div>Here is an intro</div><div>---</div><div>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</div></blockquote>` +
        (authored ? `<div>${authored}</div>` : '');
      const appleInline =
        `<div>On Jan 1, 2027, Rep wrote:</div>` +
        `<blockquote type="cite"><div>Here is an intro</div></blockquote>` +
        (authored ? `<div>${authored}</div>` : '') +
        `<blockquote type="cite"><div>---</div><div>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</div></blockquote>`;
      const plainBottom = [
        'On Mon, Jan 1, 2027, Rep wrote:',
        '> Here is an intro',
        '> ---',
        '> Unsubscribe: https://crm.example/v1/public/unsubscribe/example',
        '',
        ...(authored ? [authored] : []),
      ].join('\n');
      const plainInline = [
        'On Mon, Jan 1, 2027, Rep wrote:',
        '> Here is an intro',
        '',
        ...(authored ? [authored, ''] : []),
        '> ---',
        '> Unsubscribe: https://crm.example/v1/public/unsubscribe/example',
      ].join('\n');

      return [
        { label: 'Apple Mail HTML bottom-posted (raw)', bodyText: appleBottom },
        { label: 'Apple Mail HTML bottom-posted (stripped)', bodyText: stripHtmlToPlainText(appleBottom) },
        { label: 'Apple Mail HTML inline (raw)', bodyText: appleInline },
        { label: 'Apple Mail HTML inline (stripped)', bodyText: stripHtmlToPlainText(appleInline) },
        { label: 'Plain text bottom-posted', bodyText: plainBottom },
        { label: 'Plain text inline', bodyText: plainInline },
      ];
    };

    const runCase = (bodyText) => ({
      prepared: prepareMailboxMessage(
        {
          externalMessageId: 'msg_layout_matrix',
          direction: 'inbound',
          fromEmail: base.fromEmail,
          toEmails: ['rep@archway.example'],
          subject: base.subject,
          bodyText,
          bodyAvailable: true,
          bodyOmittedByPrivacyTier: false,
          occurredAt: '2027-01-02T10:00:00Z',
        },
        'full_content',
      ),
      classified: classifyBuyerReplyIntent({ ...base, bodyText }),
    });

    // Case 1: Positive reply + quoted unsubscribe footer
    for (const v of buildLayouts('Yes, send the contract.')) {
      const { prepared, classified } = runCase(v.bodyText);
      assert.notEqual(prepared.explicitOptOut, true, `${v.label}: Case 1 must not set explicitOptOut`);
      assert.notEqual(prepared.complianceReviewRequired, true, `${v.label}: Case 1 must not require compliance review`);
      assert.equal(classified.intent, 'ready_to_sign', `${v.label}: Case 1 intent`);
    }

    // Case 2: "Please unsubscribe me"
    for (const v of buildLayouts('Please unsubscribe me')) {
      const { prepared, classified } = runCase(v.bodyText);
      assert.equal(prepared.explicitOptOut, true, `${v.label}: Case 2 must detect explicitOptOut`);
      assert.equal(classified.intent, 'unsubscribe_optout', `${v.label}: Case 2 intent`);
    }

    // Case 3: "STOP"
    for (const v of buildLayouts('STOP')) {
      const { prepared, classified } = runCase(v.bodyText);
      assert.equal(prepared.explicitOptOut, true, `${v.label}: Case 3 must detect explicitOptOut`);
      assert.equal(classified.intent, 'unsubscribe_optout', `${v.label}: Case 3 intent`);
    }

    // Case 4: "How do I unsubscribe from your product notifications?"
    for (const v of buildLayouts('How do I unsubscribe from your product notifications?')) {
      const { prepared, classified } = runCase(v.bodyText);
      assert.notEqual(prepared.explicitOptOut, true, `${v.label}: Case 4 must not immediately suppress`);
      assert.equal(prepared.complianceReviewRequired, true, `${v.label}: Case 4 must require compliance review`);
      assert.notEqual(classified.intent, 'unsubscribe_optout', `${v.label}: Case 4 must not be unsubscribe_optout`);
      assert.equal(classified.requiresComplianceReview, true, `${v.label}: Case 4 requiresComplianceReview`);
      assert.equal(classified.proposalKind, 'opt_out_compliance', `${v.label}: Case 4 proposalKind`);
    }

    // Case 5: Quoted-only
    for (const v of buildLayouts('')) {
      const { prepared, classified } = runCase(v.bodyText);
      assert.notEqual(prepared.explicitOptOut, true, `${v.label}: Case 5 must not set explicitOptOut`);
      assert.notEqual(prepared.complianceReviewRequired, true, `${v.label}: Case 5 must not require compliance review`);
      assert.notEqual(classified.intent, 'unsubscribe_optout', `${v.label}: Case 5 must not be unsubscribe_optout`);
      assert.notEqual(classified.requiresComplianceReview, true, `${v.label}: Case 5 must not require compliance review`);
    }
  });
});
