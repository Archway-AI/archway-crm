import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const {createElement} = require('react');
const {renderToStaticMarkup} = require('react-dom/server');
const {Changes} = require('../src/components/RecordEvents.tsx');
const {emailFailure, unconfirmedEmail} = require('../src/lib/delivery.ts');

test('changes show who and both values and preserve the source with the receipt', () => {
  for (const [actor_kind,actor_id,expected] of [
    ['agent','assistant','Assistant'], ['person','casey','Casey'], ['agent','reply_agent','Agent · Reply Agent'],
  ]) {
    const history = [{id:'change',actor_kind,actor_id,source_kind:'api',ledger_receipt_id:'receipt-id',
      occurred_at:'2024-12-01',field_changes_json:{stage_slug:{before:'proposal',after:'negotiation'}}}];
    const html = renderToStaticMarkup(createElement(Changes,{history,currency:'USD'}));
    const [visible, receipt] = html.split('For developers');
    assert.match(visible, new RegExp(expected));
    assert.doesNotMatch(visible, /via API|Person ·/);
    assert.match(receipt, /source_kind.*api/s);
    assert.match(visible, /Before.*After.*Proposal.*Negotiation/s);
    assert.doesNotMatch(visible, /receipt-id|field_changes_json/);
    assert.match(receipt, /receipt-id/);
    assert.match(receipt, /field_changes_json/);
  }
});

test('a response without delivery evidence leaves the draft at risk of duplicate delivery', () => {
  assert.equal(emailFailure(new Response(), {ok:true}), unconfirmedEmail);
  assert.equal(emailFailure(new Response(), {ok:true, providerMessageId:'message'}), null);
});
