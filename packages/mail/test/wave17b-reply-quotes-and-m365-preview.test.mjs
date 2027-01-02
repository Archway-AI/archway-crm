import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractAuthoredReplyFromHtml,
  extractAuthoredReplyText,
  fetchM365BackfillPage,
  Microsoft365GraphAdapter,
  stripHtmlToPlainText,
} from '../dist/index.js';

describe('Wave 17B P0-3A: Reply-aware HTML and plain-text quote extraction', () => {
  it('separates buyer reply from quoted M365 blockquote containing Archway unsubscribe footer', () => {
    const html =
      '<p>Yes, send the contract.</p>' +
      '<blockquote><p>Here is an intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</p></blockquote>';

    const extracted = extractAuthoredReplyFromHtml(html);
    assert.equal(extracted.authoredText, 'Yes, send the contract.');
    assert.equal(extracted.hasQuotedHistory, true);
    assert.match(extracted.fullText, /Yes, send the contract\./);
    assert.match(extracted.fullText, /^> Unsubscribe: https:\/\/crm\.example\/v1\/public\/unsubscribe\/example/m);

    const fromStripped = extractAuthoredReplyText(stripHtmlToPlainText(html));
    assert.deepEqual(fromStripped.authoredLines, ['Yes, send the contract.']);
    assert.equal(fromStripped.hasQuotedHistory, true);
  });

  it('strips Gmail .gmail_quote / .gmail_attr / .gmail_extra containers', () => {
    const html = `
      <div dir="ltr">Yes, send the contract.</div>
      <br>
      <div class="gmail_quote">
        <div dir="ltr" class="gmail_attr">On Mon, Jan 1, 2027 Rep &lt;rep@acme.example&gt; wrote:<br></div>
        <blockquote class="gmail_quote">
          <div>Here is an intro</div>
          <div>---</div>
          <div>Unsubscribe: https://crm.example/v1/public/unsubscribe/gmail_tok</div>
        </blockquote>
      </div>
      <div class="gmail_extra"><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/extra_tok</p></div>
    `;

    const extracted = extractAuthoredReplyFromHtml(html);
    assert.equal(extracted.authoredText, 'Yes, send the contract.');
    assert.equal(extracted.hasQuotedHistory, true);
  });

  it('strips Outlook / M365 #appendonsend, #divRplyFwdMsg, border-top:solid, and hr+div dividers', () => {
    const outlookAppend = `
      <div>Yes, send the contract.</div>
      <div id="appendonsend"></div>
      <hr style="display:inline-block;width:98%">
      <div id="divRplyFwdMsg"><font><b>From:</b> Rep<br><b>Sent:</b> Monday</font></div>
      <div><p>Intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/outlook1</p></div>
    `;
    assert.equal(extractAuthoredReplyFromHtml(outlookAppend).authoredText, 'Yes, send the contract.');

    const outlookBorderTop = `
      <p>Yes, send the contract.</p>
      <div style="border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0in 0in 0in">
        <p><b>From:</b> Rep<br><b>Sent:</b> Tuesday</p>
      </div>
      <p>Original pitch</p>
      <p>Unsubscribe: https://crm.example/v1/public/unsubscribe/outlook2</p>
    `;
    assert.equal(extractAuthoredReplyFromHtml(outlookBorderTop).authoredText, 'Yes, send the contract.');

    const hrDivider = `
      <p>Yes, send the contract.</p>
      <hr />
      <div><p>From: Rep</p><p>Sent: Wed</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/outlook3</p></div>
    `;
    assert.equal(extractAuthoredReplyFromHtml(hrDivider).authoredText, 'Yes, send the contract.');
  });

  it('strips Apple Mail blockquote[type="cite"] and nested blockquotes', () => {
    const appleHtml = `
      <div>Yes, send the contract.</div>
      <div><br><div>On Jan 1, 2027, at 10:00 AM, Rep wrote:</div>
      <blockquote type="cite">
        <div>Earlier note</div>
        <blockquote type="cite"><div>Unsubscribe: https://crm.example/v1/public/unsubscribe/apple_nested</div></blockquote>
      </blockquote></div>
    `;
    const extracted = extractAuthoredReplyFromHtml(appleHtml);
    assert.equal(extracted.authoredText, 'Yes, send the contract.');
    assert.equal(extracted.hasQuotedHistory, true);
  });

  it('strips plain-text Archway unsubscribe footers and quoted-only replies return empty authored lines', () => {
    const plainWithFooter = [
      'Yes, send the contract.',
      '',
      '---',
      'Unsubscribe: https://crm.example/v1/public/unsubscribe/plain_tok',
    ].join('\n');
    const res1 = extractAuthoredReplyText(plainWithFooter);
    assert.deepEqual(res1.authoredLines, ['Yes, send the contract.']);
    assert.equal(res1.hasQuotedHistory, true);

    const quotedOnlyHtml =
      '<blockquote><p>Here is an intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/only_quote</p></blockquote>';
    const res2 = extractAuthoredReplyText(quotedOnlyHtml);
    assert.deepEqual(res2.authoredLines, []);
    assert.equal(res2.hasQuotedHistory, true);
  });
  it('recognizes .gmail_quote_container (without .gmail_quote) and flexible border-top: 1px solid styles', () => {
    const gmailContainerHtml = `
      <div dir="ltr">Yes, send the contract.</div>
      <div class="gmail_quote_container">
        <div class="gmail_attr">On Mon, Jan 1, 2027 Rep wrote:</div>
        <div>Here is an intro</div>
        <div>Unsubscribe: https://crm.example/v1/public/unsubscribe/gmail_container</div>
      </div>
    `;
    const gmailRes = extractAuthoredReplyFromHtml(gmailContainerHtml);
    assert.equal(gmailRes.authoredText, 'Yes, send the contract.');
    assert.equal(gmailRes.hasQuotedHistory, true);

    const flexibleBorderTopHtml = `
      <p>Yes, send the contract.</p>
      <div style="border-top: 1px solid #E1E1E1; padding-top: 4px;">
        <p>From: Rep<br>Sent: Tuesday</p>
      </div>
      <p>Unsubscribe: https://crm.example/v1/public/unsubscribe/border_flex</p>
    `;
    const borderRes = extractAuthoredReplyFromHtml(flexibleBorderTopHtml);
    assert.equal(borderRes.authoredText, 'Yes, send the contract.');
    assert.equal(borderRes.hasQuotedHistory, true);
  });

  it('preserves authored text in bottom-posted and inline Apple Mail HTML and plain-text replies after On ... wrote:', () => {
    const cases = [
      { label: 'positive', authored: 'Yes, send the contract.' },
      { label: 'explicit unsub', authored: 'Please unsubscribe me' },
      { label: 'explicit STOP', authored: 'STOP' },
      { label: 'contextual question', authored: 'How do I unsubscribe from your product notifications?' },
      { label: 'quoted-only', authored: '' },
    ];

    for (const tc of cases) {
      const expectedLines = tc.authored ? [tc.authored] : [];

      // 1. Apple Mail bottom-posted HTML (raw + stripHtmlToPlainText roundtrip)
      const appleBottom =
        `<div>On Jan 1, 2027, Rep wrote:</div>` +
        `<blockquote type="cite"><div>Here is an intro</div><div>---</div><div>Unsubscribe: https://crm.example/v1/public/unsubscribe/apple_bottom</div></blockquote>` +
        (tc.authored ? `<div>${tc.authored}</div>` : '');
      for (const payload of [appleBottom, stripHtmlToPlainText(appleBottom)]) {
        const res = extractAuthoredReplyText(payload);
        assert.deepEqual(res.authoredLines, expectedLines, `Apple Mail bottom-posted (${tc.label})`);
        assert.equal(res.hasQuotedHistory, true);
      }

      // 2. Apple Mail inline HTML (raw + stripHtmlToPlainText roundtrip)
      const appleInline =
        `<div>On Jan 1, 2027, at 10:00 AM,<br>Rep &lt;rep@acme.example&gt; wrote:</div>` +
        `<blockquote type="cite"><div>Here is an intro</div></blockquote>` +
        (tc.authored ? `<div>${tc.authored}</div>` : '') +
        `<blockquote type="cite"><div>---</div><div>Unsubscribe: https://crm.example/v1/public/unsubscribe/apple_inline</div></blockquote>`;
      for (const payload of [appleInline, stripHtmlToPlainText(appleInline)]) {
        const res = extractAuthoredReplyText(payload);
        assert.deepEqual(res.authoredLines, expectedLines, `Apple Mail inline (${tc.label})`);
        assert.equal(res.hasQuotedHistory, true);
      }

      // 3. Plain-text bottom-posted after On ... wrote: + > block
      const plainBottom = [
        'On Mon, Jan 1, 2027, Rep wrote:',
        '> Here is an intro',
        '> ---',
        '> Unsubscribe: https://crm.example/v1/public/unsubscribe/plain_bottom',
        '',
        ...(tc.authored ? [tc.authored] : []),
      ].join('\n');
      const plainBottomRes = extractAuthoredReplyText(plainBottom);
      assert.deepEqual(plainBottomRes.authoredLines, expectedLines, `Plain bottom-posted (${tc.label})`);
      assert.equal(plainBottomRes.hasQuotedHistory, true);

      // 4. Plain-text inline between > blocks
      const plainInline = [
        'On Mon, Jan 1, 2027, Rep wrote:',
        '> Here is an intro',
        '',
        ...(tc.authored ? [tc.authored, ''] : []),
        '> ---',
        '> Unsubscribe: https://crm.example/v1/public/unsubscribe/plain_inline',
      ].join('\n');
      const plainInlineRes = extractAuthoredReplyText(plainInline);
      assert.deepEqual(plainInlineRes.authoredLines, expectedLines, `Plain inline (${tc.label})`);
      assert.equal(plainInlineRes.hasQuotedHistory, true);
    }

    // Unquoted history after On ... wrote: or -----Original Message----- still cuts off cleanly
    const unquotedAfterOnWrote = [
      'Yes, send the contract.',
      '',
      'On Mon, Jan 1, 2027, Rep wrote:',
      'Here is an intro',
      'Unsubscribe: https://crm.example/v1/public/unsubscribe/unquoted',
    ].join('\n');
    assert.deepEqual(extractAuthoredReplyText(unquotedAfterOnWrote).authoredLines, ['Yes, send the contract.']);

    const unquotedAfterOrigMsg = [
      'Yes, send the contract.',
      '',
      '-----Original Message-----',
      'From: Rep <rep@acme.example>',
      'Unsubscribe: https://crm.example/v1/public/unsubscribe/origmsg',
    ].join('\n');
    assert.deepEqual(extractAuthoredReplyText(unquotedAfterOrigMsg).authoredLines, ['Yes, send the contract.']);
  });
});

describe('Wave 17B P0-4C: M365 Graph bodyPreview-only completeness rule', () => {
  it('Microsoft365GraphAdapter.sync NEVER sets bodyAvailable=true when full_content returns only bodyPreview', async () => {
    const adapter = new Microsoft365GraphAdapter({
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('sentitems')) {
          return new Response(JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-d' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'm365_preview_only',
                conversationId: 'conv_1',
                subject: 'Re: Outreach',
                bodyPreview: 'Thanks for reaching out...',
                body: { contentType: 'html', content: '' },
                from: { emailAddress: { address: 'preview@contoso.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.example' } }],
                receivedDateTime: '2027-01-02T10:00:00Z',
              },
              {
                id: 'm365_html_quoted',
                conversationId: 'conv_2',
                subject: 'Re: Contract',
                bodyPreview: 'Yes, send the contract. Here is an intro --- Unsubscribe: https://crm.example/v1/public/unsubscribe/x',
                body: {
                  contentType: 'html',
                  content:
                    '<p>Yes, send the contract.</p><blockquote><p>Here is an intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/x</p></blockquote>',
                },
                from: { emailAddress: { address: 'buyer@contoso.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.example' } }],
                receivedDateTime: '2027-01-02T10:05:00Z',
              },
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-d',
          }),
          { status: 200 },
        );
      },
    });

    const out = await adapter.sync({}, { accessToken: 'tok_m365', privacyTier: 'full_content' });
    const previewOnly = out.messages.find((m) => m.externalMessageId === 'm365_preview_only');
    assert.ok(previewOnly);
    assert.equal(previewOnly.bodyAvailable, false);
    assert.equal(previewOnly.bodyOmittedByPrivacyTier, false);
    assert.equal(previewOnly.contentStatus, 'snippet_only');
    assert.equal(previewOnly.bodyText, 'Thanks for reaching out...');

    const fullHtml = out.messages.find((m) => m.externalMessageId === 'm365_html_quoted');
    assert.ok(fullHtml);
    assert.equal(fullHtml.bodyAvailable, true);
    assert.equal(fullHtml.bodyOmittedByPrivacyTier, false);
    assert.equal(fullHtml.contentStatus, 'complete');
    assert.deepEqual(extractAuthoredReplyText(fullHtml.bodyText ?? '').authoredLines, ['Yes, send the contract.']);
  });

  it('fetchM365BackfillPage NEVER sets bodyAvailable=true when full_content returns only bodyPreview', async () => {
    const page = await fetchM365BackfillPage({
      accessToken: 'tok_m365_bf',
      folder: 'inbox',
      anchorAt: '2027-01-02T00:00:00.000Z',
      sinceAt: '2026-12-01T00:00:00.000Z',
      privacyTier: 'full_content',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            value: [
              {
                id: 'bf_m365_preview_only',
                isDraft: false,
                conversationId: 'conv_bf',
                subject: 'Re: Backfill',
                bodyPreview: 'Truncated preview without body.content',
                from: { emailAddress: { address: 'bf-preview@contoso.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.example' } }],
                receivedDateTime: '2026-12-15T12:00:00Z',
              },
            ],
          }),
          { status: 200 },
        ),
    });

    assert.equal(page.messages.length, 1);
    assert.equal(page.messages[0].bodyAvailable, false);
    assert.equal(page.messages[0].bodyOmittedByPrivacyTier, false);
    assert.equal(page.messages[0].contentStatus, 'snippet_only');
    assert.equal(page.messages[0].bodyText, 'Truncated preview without body.content');
  });
});
