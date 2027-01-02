import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const render = (component, props) => renderToStaticMarkup(createElement(component, props));

test('Inbox separates buyer replies from private notes and explains delivery', () => {
  const { InboxWorkspace } = require('../src/components/InboxWorkspace.tsx');
  const threads = [{
    thread_key: 'thread', record_title: 'Buyer', object_slug: 'person', record_id: 'a',
    contact_email: 'buyer@example.test', latest_subject: 'Request', messages: [], message_count: 0,
    latest_occurred_at: new Date().toISOString(), latest_direction: 'inbound',
  }];
  const html = render(InboxWorkspace, { initialData: { ok: true,
    integrations: { mail_transport: { from: 'sender@example.test', provider: 'sandbox' } }, threads } });
  assert.match(html, /sender@example.test.*Test mode/s);
  assert.match(html, /Withdrawn consent blocks delivery/);
  assert.match(html, /<aside.*Team notes.*buyer never sees these.*<\/aside>/s);
  const missingSender = render(InboxWorkspace, { initialData: { ok: true, threads } });
  assert.match(missingSender, /Request/);
  assert.match(missingSender, /Mailboxes could not load/);
  assert.match(missingSender, /<button[^>]+disabled[^>]*>\s*Send reply/);
});

test('Compact history leads with the event and keeps the stage conditions and actor', () => {
  const { RecordHistory } = require('../src/components/RecordEvents.tsx');
  const activities = [{
    id: 'move', kind: 'stage_change', actor_kind: 'user', actor_name: 'Maya',
    summary: 'Stage requirements met (champion linked, amount >= $1,000) — moved to Proposal',
  }];
  const history = render(RecordHistory, { activities, compact: true });
  assert.match(history, /Stage changed.*Moved to Proposal · champion linked, amount at least \$1,000 · Maya/s);
});

test('Deal drafts explain the effect of saving and link access', () => {
  const { CpqQuoteBuilder } = require('../src/components/CpqQuoteBuilder.tsx');
  const { DealRoomSellerPanel } = require('../src/components/DealRoomSellerPanel.tsx');
  const props = { dealTitle: 'Renewal', dealId: 'deal', quotes: [{ id: 'q', status: 'sent', version_num: 1, title: 'Original' }], nextVersionNum: 2 };
  const draft = render(CpqQuoteBuilder, props);
  assert.match(draft, /Update deal amount and currency when saving draft/);
  assert.match(draft, /Saving keeps the deal amount unchanged unless checked above/);
  assert.match(draft, /Earlier links still show their original quote until they expire or are revoked/);
  const total = draft.split('<strong>Total</strong>')[1]?.split('</section>')[0];
  assert.match(total, /<strong aria-live="polite">Total unavailable<\/strong>/);
  assert.doesNotMatch(total, /At list price|Discount|\$12,000/);
  assert.doesNotMatch(draft, /Annual Platform Subscription|value="12000"/);
  assert.match(draft, /Deal currency unavailable. This draft defaults to USD./);
  const known = render(CpqQuoteBuilder, { ...props, defaultCurrency: 'cad' });
  assert.match(known, /Canadian [Dd]ollar \(CAD\)/);
  assert.doesNotMatch(known, /defaults to USD/);
  const room = render(DealRoomSellerPanel, props);
  assert.match(room, /Anyone with the link.*comment, add files.*accept and sign.*pay.*30 days/s);
  assert.match(room, /Questions from the buyer/);
});

test('Quote display keeps recorded amounts separate from a guessed currency', () => {
  const { formatQuoteCents, quoteCurrencyCode } = require('../src/lib/quote-display.ts');
  assert.equal(formatQuoteCents(0, 'USD'), '$0');
  assert.equal(formatQuoteCents('1200000', ' usd '), '$12,000');
  assert.equal(formatQuoteCents('319', 'EUR'), '€3.19');
  for (const value of [null, undefined, '', ' ', 'hidden', false, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatQuoteCents(value, 'USD'), 'Amount unavailable');
  }
  for (const code of [null, undefined, 'ZZZ', 'XXX', 'XTS', '1AB']) {
    assert.equal(quoteCurrencyCode(code), '');
    assert.equal(formatQuoteCents(319, code), '3.19 (currency not set)');
  }
});

test('Quote display keeps the pending warning and the amount from each version', () => {
  const { DealRoomSellerPanel } = require('../src/components/DealRoomSellerPanel.tsx');
  const html = render(DealRoomSellerPanel, {
    dealId: 'deal', dealTitle: 'Renewal', quotes: [
      { id: 'new', status: 'pending_approval', version_num: 2, total_cents: 5500, currency: null },
      { id: 'sent', status: 'sent', version_num: 1, total_cents: 2500, currency: 'EUR' },
    ],
  });
  assert.match(html, /55 \(currency not set\)/);
  assert.doesNotMatch(html, /\$55/);
  assert.match(html, /Already sent · Quote 1 · €25/);
  assert.match(html, /Wait for approval before sharing/);
});

test('Quote display keeps amounts in the share panel consistent with the quote list', () => {
  const { DealRoomSellerPanel } = require('../src/components/DealRoomSellerPanel.tsx');
  const { formatQuoteCents } = require('../src/lib/quote-display.ts');
  for (const [cents, currency, expected] of [
    [0, 'USD', '$0'], ['0', 'CAD', 'CA$0'],
    ['123456', 'CAD', 'CA$1,234.56'], ['319', 'USD', '$3.19'],
    ['319', null, '3.19 (currency not set)'], ['5.5', 'CAD', 'Amount unavailable'],
    ['hidden', 'USD', 'Amount unavailable'], [null, 'USD', 'Amount unavailable'],
  ]) {
    assert.equal(formatQuoteCents(cents, currency), expected);
    const html = render(DealRoomSellerPanel, {
      dealId: 'deal', dealTitle: 'Renewal', quotes: [
        { id: 'new', status: 'pending_approval', version_num: 2, total_cents: cents, currency },
        { id: 'sent', status: 'sent', version_num: 1, total_cents: cents, currency },
      ],
    });
    const rows = [...html.matchAll(/<p class="crm-help">([^<]*)<\/p>/g)].map(match => match[1]);
    assert.ok(rows.some(row => row.startsWith('Quote 2 · ') && row.endsWith(' · ' + expected)));
    assert.ok(rows.includes('Already sent · Quote 1 · ' + expected));
    assert.match(html, /Wait for approval before sharing/);
  }
});

test('Reports distinguish unavailable reads from measured zeros', () => {
  const { ReportsDashboardView } = require('../src/components/ReportsDashboardView.tsx');
  const missing = render(ReportsDashboardView, { initialData: { ok: true } });
  assert.match(missing, /Sales totals unavailable/);
  assert.match(missing, /Forecast unavailable/);
  assert.doesNotMatch(missing, /\$0/);
  const html = render(ReportsDashboardView, { initialData: { ok: true, measures: {
    deals_created: 4, open_pipeline_cents: 0, weighted_pipeline_cents: 0, closed_won_revenue_cents: 0,
    deals_won: 1, deals_lost: 2, win_rate_bps: 0, quotes_issued: 0, quotes_accepted: 0, quote_acceptance_rate_bps: 0,
  } } });
  assert.match(html.replace(/<[^>]*>/g, ' '), /Open deals\s+0 · Currency unavailable\s+1 deal\b/);
  assert.match(html, /Quotes accepted/);
});

test('Pipeline settings expose the stage editor and pipeline creation', () => {
  const { PipelineBuilderDrawer } = require('../src/components/PipelineBuilderDrawer.tsx');
  const page = render(PipelineBuilderDrawer, {mode:'page'});
  assert.match(page, /New pipeline/);
  assert.match(page, /No active pipelines/);
});

test('Failed row export keeps original data with reasons and protects spreadsheet cells', () => {
  const { parsePreviewCsv, failureFile } = require('../src/lib/csv-import.ts');
  const input = parsePreviewCsv('Name,Domain\nCorrect,valid.test\n"=1+1",\n"Name, Long",\n+,\n-,\n@,');
  const file = failureFile(input, [{row:2,reason:'Missing key'}, ...[3,4,5,6].map(row => ({row,reason:'Missing key'}))]);
  assert.deepEqual(parsePreviewCsv(file).rows, [
    ['2','Missing key',"'=1+1",''], ['3','Missing key','Name, Long',''],
    ['4','Missing key',"'+",''], ['5','Missing key',"'-",''], ['6','Missing key',"'@",''],
  ]);
});

test('Assistant previews proposals, keeps trace details separate and treats email as text', () => {
  const { AskWorkspace } = require('../src/components/AskWorkspace.tsx');
  const html = render(AskWorkspace, {initialBootstrap: { active_thread: {
    thread: { id: 'a', title: 'Request' },
    turns: [{
      id: 'b', question: 'What changed?', answer_markdown: '<script>run()</script> [Change](/api/write)',
      proposed_actions: [{ id: 'suggestion', kind: 'update_record', title: 'Edit deal', payload: {patch: {title: 'New title'}} }],
      tool_calls: [{id:'tool', tool:'search_example'}],
    }],
  } }});
  assert.match(html, /Before.*Current values unavailable.*After.*New title/s);
  assert.doesNotMatch(html.split('Suggested next steps')[0], /search_example/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /href="\/api\/write"|<script>run/);
});

test('Directory tasks render in the page and explain what will change', () => {
  const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');
  const { DuplicateMergeDialog } = require('../src/components/DuplicateMergeDialog.tsx');
  const props = { objectSlug: 'company', open: true };
  const csv = render(CsvImportWizardDialog, props);
  const pairs = render(DuplicateMergeDialog, props);
  assert.match(csv, /Import companies.*Choose file.*paste the rows/s);
  assert.match(pairs, /Possible duplicates.*The one you keep gets the history and links of both\. The other record is archived\./s);
  assert.doesNotMatch(csv + pairs, /role="dialog"/);
});

test('Stage chart separates deal currencies without using the pipeline default', () => {
  const { ReportsDashboardView } = require('../src/components/ReportsDashboardView.tsx');
  const board = { columns: [{
    stage: { name: 'Review', slug: 'review' },
    rawCents: 9000,
    deals: [{currency:'EUR',amount_cents:2500}, {currency:'USD',amount_cents:6500}],
  }] };
  const html = render(ReportsDashboardView, { initialData: { ok:true, board } });
  assert.match(html, /Review.*2 deals.*25 EUR.*65 USD/s);
  assert.doesNotMatch(html, /90 USD/);
});

test('Assistant shows the full change before approval and blocks empty changes', () => {
  const { ProposalChanges, hasProposalChanges } = require('../src/components/ProposalChanges.tsx');
  const preview = (payload, kind = 'update_record') =>
    render(ProposalChanges, {kind, payload}).split('<details')[0];
  assert.match(preview({stage_slug:'closed_won'}, 'stage_move'), /Stage · Closed won/i);
  const edit = preview({patch:{currency:'EUR',
    owner_id:'o1', owner_name:'Sam', stage_slug:'review', stage_name:'Review pricing',
    amount_cents:500000, probability_bps:4000, close_date:'2030-02-10',
  }, extra_key:'Still visible'});
  for (const text of ['Sam','Review pricing','€5,000','40%','10 Feb 2030']) {
    assert.ok(edit.includes(text), text);
  }
  assert.doesNotMatch(edit,/Still visible|extra_key/);
  assert.match(preview({patch:{company_id:'c1'}}), /Company · Name unavailable/);
  assert.match(preview({patch:{other_id:'abc'}}), /Other · Identifier available under For developers/);
  assert.doesNotMatch(preview({patch:{company_id:'c1',other_id:'abc'}}), /c1|abc|other_id/);
  assert.equal(hasProposalChanges({before:{title:'Old'},patch:{id:'i',record_id:'r',trace:'t'}}), false);
});

test('Assistant disables approval when only diagnostics are present', () => {
  const { AskWorkspace } = require('../src/components/AskWorkspace.tsx');
  const html = render(AskWorkspace, {initialBootstrap: {active_thread: {
    thread: {id:'thread', title:'Question'},
    turns: [{id:'turn', question:'Review', proposed_actions: [
      {id:'empty', kind:'update_record', title:'Edit', payload:{patch:{record_id:'r',trace:'t'}}},
    ]}],
  }}});
  assert.match(html, /No changes available to review/);
  assert.doesNotMatch(html.split('No changes available to review')[0], /Show change here/);
  assert.match(html, /<button[^>]*disabled[^>]*>\s*Approve and run/);
});

for (const slug of ['deal', 'company']) {
  test('Pending quote language on a ' + slug + ' describes status without assigning approval or promising delivery', () => {
    const { AppRouterContext } = require('next/dist/shared/lib/app-router-context.shared-runtime.js');
    const { Record360View } = require('../src/components/Record360View.tsx');
    function pending(source, recipient_email) {
      const quote = {
        id: 'quote_2', version_num: 2, status: 'pending_approval', recipient_email,
        total_cents: 12500, currency: 'CAD', discount_bps: 1200,
      };
      const company = slug === 'company';
      const name = company ? 'Company' : 'Deal';
      const html = renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} },
        createElement(Record360View, {
          slug,
          companyReviewQuote: company ? quote : undefined,
          initialContext: {
            source,
            object: { slug, singular_name: name, plural_name: company ? 'Companies' : 'Deals', fields_json: [] },
            record: company ? { id: '42', name: 'Sample Company', custom_fields: {} } : {
              id: '42', title: 'Sample deal', stage_slug: 'proposal', status: 'open',
              amount_cents: 12500, currency: 'CAD', custom_fields: {},
            },
            related: { company: null, people: [], deals: [], quotes: company ? [] : [quote] },
            links: [], activities: [], tasks: [], documents: [], history: [], memories: [], meetingPreps: [],
            record_layout: null, redirectedFrom: null, relationship: null, relationshipBreakdown: null,
          },
        }),
      ));
      const start = html.indexOf('class="crm-quote-review"');
      const end = html.indexOf('</a>', start);
      assert.ok(start >= 0 && end > start);
      const notice = html.slice(start, end);
      assert.match(notice, /role="status"/);
      assert.match(notice, company ? /Waiting for approval.*Quote 2/s : /Quote 2 is waiting for approval/);
      assert.match(notice, /12% below list price/);
      assert.match(notice, /href="\/today\?reviewQuote=quote_2"[^>]*>Review quote/);
      assert.doesNotMatch(notice, /your (?:decision|approval)|Approval sends/i);
      return notice;
    }

    const addressed = pending('live', 'buyer@example.test');
    assert.match(addressed, /buyer@example\.test.*Approval can send the quote by email\. Check the recipient first\./s);
    const missing = pending('live', '  ');
    assert.match(missing, /Not known.*A recipient is required to send this quote\./s);
    assert.doesNotMatch(missing, /Approval can send/);
    const preview = pending('preview', 'buyer@example.test');
    assert.match(preview, /Sample data\. No email will be sent\./);
    assert.doesNotMatch(preview, /Approval can send/);
  });
}

const roomChanges = 'When you create a room, CRM may add milestones. It does not create a deal or a quote, and it does not change the deal amount or currency.';
const untrueRoomClaims = /create a deal and|If CRM creates a quote|replaces the deal amount|USD/;

test('Buyer links use a visible description before either room action', () => {
  const { BuyerRoomAction } = require('../src/components/BuyerLinkAccess.tsx');
  for (const [placement, label] of [['menu', 'Share buyer room'], ['panel', 'Create buyer room']]) {
    for (const disabled of [false, true]) {
      const html = render(BuyerRoomAction, { placement, disabled, onClick: () => assert.fail('Unexpected action') });
      const description = html.match(/<p[^>]* id="([^"]+)"[^>]*>([^<]+)<\/p>/);
      const button = html.match(/<button\b([^>]*)>([^<]+)<\/button>/);
      assert.ok(description && button && description.index < button.index);
      assert.ok(button[1].includes(`aria-describedby="${description[1]}"`));
      assert.equal(button[2], label);
      assert.equal(button[1].includes('disabled='), disabled);
      assert.equal(description[2], roomChanges);
      assert.doesNotMatch(description[2], untrueRoomClaims);
    }
  }
});

for (const [slug, row] of [
  ['company', { id: 'c1', name: 'Sample Company' }],
  ['deal', { id: 'd1', title: 'Sample deal', status: 'open' }],
]) {
  test('Bulk buyer room review for a ' + slug + ' says what creating a room changes', (t) => {
    const { AppRouterContext } = require('next/dist/shared/lib/app-router-context.shared-runtime.js');
    const { SearchParamsContext } = require('next/dist/shared/lib/hooks-client-context.shared-runtime.js');
    const { DirectoryView } = require('../src/components/DirectoryView.tsx');
    // Static HTML drops event handlers. Select the row and open the review from the real elements.
    const runtime = require('react/jsx-runtime');
    const jsx = runtime.jsx;
    let selected = false;
    let opened = false;
    let review;
    t.mock.method(runtime, 'jsx', (type, props, key) => {
      if (!selected && props['aria-label'] === 'Select all ' + slug) {
        selected = true;
        props.onCheckedChange();
      }
      if (!opened && type === 'button' && props.children === 'Create buyer rooms') {
        opened = true;
        props.onClick();
      }
      if (type === 'p' && String(props.children).startsWith('Create rooms for')) review = props.children;
      return jsx(type, props, key);
    });
    const view = createElement(DirectoryView, {
      activeSlug: slug, objects: [{ slug, singular_name: slug, plural_name: slug, kind: 'standard', fields: [] }],
      lists: [], initialRows: [row], initialQuery: '', initialChips: [], initialFilterAst: null, dataSource: 'live',
    });
    renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} },
      createElement(SearchParamsContext.Provider, { value: new URLSearchParams() }, view)));
    assert.equal(review, 'Create rooms for up to five selected records with an existing open quote. '
      + 'Records without a quote or already closed are skipped without changing deal values. '
      + roomChanges + ' Anyone with a link can read the quote and may be able to view shared files, sign and pay.');
    assert.doesNotMatch(review, untrueRoomClaims);
  });
}

test('Buyer links use the returned expiry and describe access', () => {
  const { BuyerLinkAccess } = require('../src/components/BuyerLinkAccess.tsx');
  const html = render(BuyerLinkAccess, {expires:'2032-02-03T12:00:00Z'});
  assert.match(html, /Anyone with the link can read the quote until 3 Feb 2032/);
  assert.match(html, /may also be able to.*comment, add files.*accept and sign.*pay/s);
  assert.equal(html.match(/Closing this panel does not revoke the link/g)?.length, 1);
  assert.match(html, /select the quote in Buyer room, open More and choose Revoke under Buyer links/);
  const missing = render(BuyerLinkAccess, { expires: 'unknown' });
  assert.match(missing, /date unavailable/);
  assert.match(missing, /Closing this panel does not revoke the link/);
  const before = render(BuyerLinkAccess, { days: 7 });
  assert.match(before, /New links last 7 days.*No email is sent/);
  assert.doesNotMatch(before, /Closing this panel/);
});

test('Buyer links use the full quote warning for deal and company rooms without a selected version', () => {
  const { IssuedLinkDetails } = require('../src/components/BuyerLinkAccess.tsx');
  for (const link of [
    { label: 'Buyer link for quote 2', quoteId: 'quote-2' },
    { label: 'Buyer room for Renewal' },
    { label: 'Buyer room for Sample Company' },
  ]) {
    const html = render(IssuedLinkDetails, { portal: { ...link, quote: true, expires: '2032-02-03T12:00:00Z' } });
    assert.match(html, /Anyone with the link can read the quote until 3 Feb 2032/);
    assert.match(html, /may also be able to read the conversation and shared files, comment, add files.*accept and sign the quote, and pay/);
    assert.equal(html.match(/Closing this panel does not revoke the link/g)?.length, 1);
    assert.match(html, /open the deal, select the quote in Buyer room, open More and choose Revoke under Buyer links/);
    assert.match(html, /Revoke each link separately/);
    if (link.quoteId) assert.match(html, /This link opens quote 2/);
    else assert.match(html, /Share this link only with the intended buyer/);
  }
  const undated = render(IssuedLinkDetails, { portal: { label: 'Buyer room for Renewal', quote: true } });
  assert.match(undated, /read the quote until the link expires \(date unavailable\)/);
  assert.match(undated, /Revoke under Buyer links/);
});

test('Buyer links use separate copy for bookings', () => {
  const { IssuedLinkDetails } = require('../src/components/BuyerLinkAccess.tsx');
  const html = render(IssuedLinkDetails, { portal: {
    label: 'Booking link for Renewal', quote: false, expires: '2032-02-03T12:00:00Z',
  } });
  assert.match(html, /Good until.*3 Feb 2032/);
  assert.match(html, /Closing this panel leaves the link active/);
  assert.doesNotMatch(html, /quote|shared files|sign the|and pay|Revoke/);
});

test('Buyer links use per-link expiries in bulk and explain how to revoke each link', () => {
  const { BuyerLinkAccess, buyerLinkExpiry } = require('../src/components/BuyerLinkAccess.tsx');
  const html = render(BuyerLinkAccess, { bulk: true });
  assert.match(html, /read the quote until the link expires/);
  assert.match(html, /shared files.*accept and sign the quote, and pay/);
  assert.match(html, /open the deal.*Buyer room.*Revoke under Buyer links.*Revoke each link separately/);
  assert.doesNotMatch(html, /date unavailable|days/);
  assert.deepEqual(['2032-02-03T12:00:00Z', '2032-02-05T15:00:00Z', 'unknown', undefined].map(buyerLinkExpiry),
    ['3 Feb 2032', '5 Feb 2032', null, null]);
});

function suggested(kind, payload) {
  const { AskWorkspace } = require('../src/components/AskWorkspace.tsx');
  return render(AskWorkspace, {initialBootstrap:{active_thread:{
    thread:{id:'thread',title:'Question'}, turns:[{id:'turn',question:'Review',
      citations:[{href:'/records/deal/a',label:'North'}, {href:'/records/deal/b',label:'South'}],
      proposed_actions:[{id:'edit',title:'Edit',kind,record_id:'a',object_slug:'deal',payload}],
    }],
  }}}).split('Suggested next steps').pop();
}

test('addresses alone cannot enable approval', () => {
  const html = suggested('update_record',{object_slug:'deal',record_id:'a'});
  assert.match(html,/No changes available to review/);
  assert.match(html,/<button[^>]*disabled[^>]*>\s*Approve and run/);
});

test('task target must match the cited record', () => {
  const html = suggested('create_task',{record_id:'b',title:'Call'});
  assert.match(html,/different record.*North.*South/s);
  assert.match(html,/<button[^>]*disabled[^>]*>\s*Approve and run/);
  assert.match(suggested('log_note',{record_id:'x',summary:'Call'}), /name unavailable/i);
});

test('implicit thread assignment identifies the approver', () => {
  assert.match(suggested('assign_thread',{thread_key:'deal:a'}), /Assigns it to you/);
});

test('nested record references retain counts and readable names', () => {
  const html = suggested('update_record',{patch:{records:[{id:'a'},{record_id:'b'}],related:{id:'c'}}});
  assert.match(html,/2 records.*North.*South.*1 record.*name unavailable/s);
});

test('delivery distinguishes temporary waits, pauses and final stops', () => {
  const {deliveryRules} = require('../src/components/SequenceTemplatesPanel.tsx');
  assert.match(deliveryRules,/cannot be resumed/i);
  assert.match(deliveryRules,/pause.*until.*resume.*existing customer.*urgent.*sending is off/i);
  assert.match(deliveryRules,/daily limit.*12 hours/);
});

test('job failure separates the reason from its introduction', () => {
  const {JobFailure} = require('../src/components/AskWorkspace.tsx');
  assert.match(render(JobFailure,{reason:'Timeout'}),/this job\. Timeout/);
});

test('settings separates product, price list and rate tables at their existing addresses', () => {
  const {AppRouterContext} = require('next/dist/shared/lib/app-router-context.shared-runtime.js');
  const {CatalogSettingsView} = require('../src/components/CatalogSettingsView.tsx');
  const initialData = {ok:true,products:[{id:'one',name:'Annual plan',sku:'AN',billing_interval:'annual',default_unit_price_cents:1200,currency:'USD'}],
    price_books:[{id:'two',name:'Partner terms',default_discount_bps:375,currency:'USD'}],
    fx_rates:[{id:'three',from_currency:'USD',to_currency:'CAD',rate_micros:1250001,as_of_date:'2030-01-10'}]};
  const show = initialTab => renderToStaticMarkup(createElement(AppRouterContext.Provider,{value:{}},
    createElement(CatalogSettingsView,{initialData,initialTab})));
  assert.match(show('products'),/Annual plan.*\$12/s);
  assert.doesNotMatch(show('products'),/Partner terms/);
  assert.match(show('price_books'),/Partner terms.*3.75%/s);
  assert.match(show('fx_rates'),/1.250001.*10 Jan 2030.*as soon as you save.*Saved quotes/s);
});

test('settings opens stages and fields without exposing an edit form by default', () => {
  const {PipelineBuilderDrawer} = require('../src/components/PipelineBuilderDrawer.tsx');
  const {WorkspaceStudioPanel} = require('../src/components/WorkspaceStudioPanel.tsx');
  assert.match(render(PipelineBuilderDrawer,{mode:'embedded'}),/No active pipelines/);
  assert.match(render(WorkspaceStudioPanel,{mode:'studio'}),/Loading fields/);
});

test('forms, rules, calendar and alerts expose their own controls', () => {
  const {WebFormsStudioPanel} = require('../src/components/WebFormsStudioPanel.tsx');
  const {CatalogSettingsView} = require('../src/components/CatalogSettingsView.tsx');
  const {TeamAlertsStudioPanel} = require('../src/components/TeamAlertsStudioPanel.tsx');
  const {CaptureRulesStudioPanel} = require('../src/components/CaptureRulesStudioPanel.tsx');
  const {KnowledgeSkillsPanel} = require('../src/components/KnowledgeSkillsPanel.tsx');
  const {WorkspaceStudioPanel} = require('../src/components/WorkspaceStudioPanel.tsx');
  const forms = render(WebFormsStudioPanel);
  assert.match(forms,/Web forms.*Booking.*Estimates.*Visitor tracking.*Buyer pages look/s);
  assert.doesNotMatch(forms,/wf-slug/);
  assert.match(render(CatalogSettingsView,{initialTab:'calendars',initialData:{ok:true,products:[]}}),/Booking hours.*Team calendars/s);
  assert.match(render(TeamAlertsStudioPanel),/Your own notices/);
  assert.match(render(CaptureRulesStudioPanel,{initial:'When this happens'}),/No custom rules/);
  assert.match(render(CaptureRulesStudioPanel,{initial:'Who gets new leads'}),/Who gets new leads.*Try|Who gets new leads.*Priority/s);
  assert.match(render(KnowledgeSkillsPanel,{initial:'Assistant memory'}),/memory/i);
  assert.match(render(KnowledgeSkillsPanel,{initial:'Playbooks'}),/Loading playbooks/);
});

test('roles separate organization permissions, teams, sign-in and restore', () => {
  const {RoleSettings} = require('../src/components/RoleSettings.tsx');
  const {DeletedItemsSection,ChannelPolicySection} = require('../src/components/GovernancePoliciesPanel.tsx');
  assert.match(render(RoleSettings),/A person without a role here follows their base role/);
  assert.match(render(RoleSettings,{initial:'Teams and areas'}),/New leads go to the first area that fits/);
  const identity = render(RoleSettings,{initial:'Sign-in'});
  assert.match(identity,/Company sign-in.*Single sign-on.*Set up.*Add and remove people by itself.*Access key.*Make a key.*Address to give.*Browser extension/s);
  assert.doesNotMatch(identity, /<details[^>]*>(?:(?!<\/details>).)*id="ea-(sso-name|scim-label)"/s);
  assert.match(render(ChannelPolicySection,{initialJson:{policies:[{domain:'deletion',channel:'agents',level:'no_one'}]}}),/Archive records.*No one/s);
  assert.match(render(DeletedItemsSection,{initialJson:{items:[{id:'x',object_slug:'deal',title:'Delivery',archived_at:'2031-04-05'}]}}),/Delivery.*5 Apr 2031.*Restore/s);
});

test('service settings separate mail, transcript previews and developer addresses', () => {
  const { GovernanceView } = require('../src/components/GovernanceView.tsx');
  const initialData = { ok: true, principals: [], subscriptions: [
    {id:'sub',name:'Order updates',target_url:'https://example.test/private-path',event_types_json:['*'],status:'active'}
  ] };
  const page = (section, initialView) => render(GovernanceView, { initialData, section, initialView });
  assert.match(page('connectors'), /Set up/);
  const calls = page('mailboxes', 'Call transcripts');
  assert.match(calls, /Preview/);
  assert.doesNotMatch(calls, /Copy HMAC Secret/);
  const deliveries = page('runtime');
  assert.match(deliveries, /Order updates.*example.test.*Remove/s);
  assert.doesNotMatch(deliveries, /private-path/);
  assert.match(page('runtime','Agents at work'), /No current holds/);
});

test('agents show access, keep results separate and explain higher permissions', () => {
  const { GovernanceView } = require('../src/components/GovernanceView.tsx');
  const { AgentEvalBenchPanel } = require('../src/components/AgentEvalBenchPanel.tsx');
  const { stepQuestion } = require('../src/components/agent-access.ts');
  const agents = ['shadow_mode','human_approved','bounded_autonomous'].map((autonomy_rung,i)=>({
    id:'agent'+i, slug:'helper'+i, display_name:'Sales helper '+i, autonomy_rung,
    allowed_tools_json:['crm_query_records'], status:'active', key_prefix:'private-prefix'
  }));
  const html = render(GovernanceView,{initialData:{ok:true,principals:agents}});
  assert.match(html,/Suggests only.*Acts after a yes.*Acts within limits/s);
  assert.doesNotMatch(html,/private-prefix/);
  assert.match(stepQuestion('Helper','bounded_autonomous',['crm_query_records']),/without asking.*Reads records/i);
  const initialRuns=agents.map((agent,i)=>({id:'run'+i,agent_slug:agent.slug,model_label:'Model '+i,created_at:'2026-12-26',case_count:8,accuracy_bps:9500,opt_out_compliance_bps:10000,passed_promotion_gate:true}));
  const tests = render(AgentEvalBenchPanel,{agents,initialRuns,initialAgent:'agent1'});
  assert.match(tests,/Model 1/);
  assert.match(tests,/Model 0/);
  assert.match(render(AgentEvalBenchPanel,{agents,initialRuns,initialAgent:'missing'}),/no longer available/);
});

test('search opens specific settings and the shortcut list uses the menu names',async()=>{
  const {crmSearch}=require('../src/components/crm-search.ts');
  const {GO_SHORTCUTS}=require('../src/lib/power-user.ts');
  const before=global.fetch;
  try{
    global.fetch=async()=>Response.json({ok:true,hits:[]});
    let path;
    const search=crmSearch([],[],[],value=>{path=value});
    const results=await search('archived',new AbortController().signal);
    results.find(item=>item.label==='Archived').onSelect();
    assert.equal(path,'/catalog?tab=rbac&view=Archived');
    assert.equal(GO_SHORTCUTS.find(item=>item.key==='g').label,'Agents');
  }finally{global.fetch=before;}
});

test('new tasks show their target and assignee without an edit comparison', () => {
  const html = suggested('create_task', {title:'Call', due_at:'2030-01-01'});
  assert.match(html, /<dt>Deal<\/dt><dd>North<\/dd>.*<dt>Task<\/dt><dd>Call<\/dd>.*Assigned to.*You.*Due.*2030/s);
  assert.doesNotMatch(html, /<dt>Before|<dt>After/);
  assert.equal(html.match(/Request details/g)?.length, 1);
});

test('a conflicting task identifies both records and keeps approval blocked', () => {
  const html = suggested('create_task',{record_id:'b',title:'Call'});
  assert.match(html,/The target changed\./);
  assert.match(html,/Expected.*North.*Proposed target.*South/s);
  assert.match(html,/<button[^>]*disabled[^>]*>\s*Approve and run/);
});

test('relationship evidence leaves a missing score unavailable', () => {
  const {RelationshipHealthCard} = require('../src/components/RelationshipHealthCard.tsx');
  const html = render(RelationshipHealthCard,{recordId:'a',objectSlug:'person',initialScore:null});
  assert.match(html,/Score not available/);
  assert.doesNotMatch(html,/0\/100/);
});

test('Assistant charts distinguish missing observations from measured zero', () => {
  const { AskArtifactChartCard } = require('../src/components/AskRichArtifacts.tsx');
  const html = render(AskArtifactChartCard, {artifact:{title:'Stage amounts', chart_type:'bar',
    unit:'number', series:[{label:'Proposal',value:null},{label:'Review',value:0}]}});
  assert.match(html, /Proposal[^<]*<\/span>.*Unavailable/s);
  assert.match(html, /Review.*<strong>0<\/strong>/s);
});

test('funnel conversion needs a positive baseline, including the first stage', () => {
  const {InteractiveSvgChart} = require('../src/components/InteractiveSvgCharts.tsx');
  const chart = values => render(InteractiveSvgChart, {chartType:'funnel',title:'Sales',metric:'count',
    rows:values.map((value,i)=>({group_key:String(i),value,record_count:value}))});
  assert.doesNotMatch(chart([0,0]), /\d+% conversion/);
  assert.match(chart([4,0]), /0% conversion/);
  assert.match(chart([4,2]), /50% conversion/);
});

test('win rate charts omit missing observations and keep measured zero', () => {
  const {InteractiveSvgChart} = require('../src/components/InteractiveSvgCharts.tsx');
  const html = render(InteractiveSvgChart, {chartType:'line',title:'Wins',metric:'win_rate',rows:[
    {group_key:'First',series_key:'East',value:0,record_count:1},
    {group_key:'Second',series_key:'West',value:100,record_count:1},
    {group_key:'Third',series_key:'East',value:0,record_count:0},
  ]});
  assert.equal(html.match(/<circle /g)?.length, 2);
  assert.match(html, /First \(East\): 0%/);
});

test('the outcome question counts exactly the loaded deals submitted', () => {
  const {outcomeReview} = require('../src/lib/directory-inline-csv.ts');
  const review = outcomeReview([{id:'a', title:'First'}, {id:'b', title:'Second'}], ['a','off-page']);
  assert.equal(review.title, 'Update 1 deal');
  assert.deepEqual(review.entries.map(row => row.id), ['a']);
});

test('enrollment counts only reviewed assignments and explains every skipped person', () => {
  const {enrollmentReview} = require('../src/lib/directory-inline-csv.ts');
  const review = enrollmentReview([{id:'a',title:'First'}, {id:'b',title:'Second'}, {id:'c',title:'Third'}],
    ['a','other'], [{person_id:'b',reason:'CONSENT_WITHDRAWN'}]);
  assert.equal(review.confirm, 'Enroll 1 person');
  assert.deepEqual(review.ids, ['a']);
  assert.equal(review.skipped.length, 2);
  assert.match(review.skipped[0], /Second.*consent/i);
  assert.match(review.skipped[1], /Third.*not verified/i);
  const existing = enrollmentReview([{id:'d', title:'Fourth'}], [], [{person_id:'d', reason:'ALREADY_ENROLLED'}]);
  assert.deepEqual(existing.skipped, ['Fourth is already enrolled.']);
});
test('company health separates the owner and measured relationship from a missing deal score', () => {
  const {RelationshipHealthCard} = require('../src/components/RelationshipHealthCard.tsx');
  const html = render(RelationshipHealthCard,{recordId:'a',objectSlug:'company',owner:'Alice',
    initialScore:{score:61,tier:'warm',team_connections:[],trend:'steady'}});
  assert.match(html,/Warm.*Alice.*Evidence.*Score not available.*deal score/s);
});
test('setup shows the connected organization and leaves unconnected services actionable', () => {
  const {TodayOnboardingChecklist} = require('../src/components/TodayOnboardingChecklist.tsx');
  const html = render(TodayOnboardingChecklist,{organizationConnected:true,organizationName:'North',
    mailboxCount:0,agentReady:false,onDismiss:()=>{}});
  assert.match(html,/1 of 5 done \(20%\).*North, from Archway Console.*Done.*Connect email/s);
  assert.match(html,/button[^>]+aria-label="More setup tools"/);
  assert.doesNotMatch(html,/href="\/catalog">Done/);
});
test('setup checklist progresses from 0% to partial to 100% on persisted workspace counts without requiring team invites', () => {
  const {TodayOnboardingChecklist} = require('../src/components/TodayOnboardingChecklist.tsx');
  const zeroHtml = render(TodayOnboardingChecklist, {
    organizationConnected: false,
    companyCount: 0,
    personCount: 0,
    mailboxCount: 0,
    dealCount: 0,
    taskCount: 0,
    proposalCount: 0,
    agentReady: false,
    onDismiss: () => {},
  });
  assert.match(zeroHtml, /0 of 5 done \(0%\)/);
  assert.match(zeroHtml, /Skip for now/);
  assert.match(zeroHtml, /Invite teammates \(optional\)/);

  const partialHtml = render(TodayOnboardingChecklist, {
    organizationConnected: true,
    organizationName: 'Solo Studio',
    companyCount: 3,
    personCount: 0,
    mailboxCount: 0,
    dealCount: 1,
    taskCount: 0,
    proposalCount: 0,
    agentReady: false,
    onDismiss: () => {},
  });
  assert.match(partialHtml, /3 of 5 done \(60%\)/);
  assert.match(partialHtml, /3 customer records persisted/);

  const completeWithMailboxHtml = render(TodayOnboardingChecklist, {
    organizationConnected: true,
    organizationName: 'Solo Studio',
    companyCount: 2,
    personCount: 1,
    mailboxCount: 1,
    dealCount: 1,
    taskCount: 2,
    proposalCount: 1,
    agentReady: true,
    onDismiss: () => {},
  });
  assert.match(completeWithMailboxHtml, /5 of 5 done \(100%\)/);
  assert.match(completeWithMailboxHtml, /Setup complete/);
  assert.match(completeWithMailboxHtml, /Finish setup/);

  const completeSoloSkipMailboxHtml = render(TodayOnboardingChecklist, {
    organizationConnected: true,
    organizationName: 'Solo Studio',
    companyCount: 0,
    personCount: 1,
    mailboxCount: 0,
    mailboxSkipped: true,
    dealCount: 0,
    taskCount: 1,
    proposalCount: 1,
    agentReady: false,
    onDismiss: () => {},
  });
  assert.match(completeSoloSkipMailboxHtml, /5 of 5 done \(100%\)/);
  assert.match(completeSoloSkipMailboxHtml, /Email setup skipped for now/);
});
